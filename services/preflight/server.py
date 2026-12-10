"""PDF preflight checker — the pre-press gate before PROOF_REVIEW.

Deliberately lighter than a full ISO 15930 PDF/X conformance validator
(veraPDF is the real thing for that, but it's a JVM service and this project
already learned the hard way that stacking JVMs on a modest dev/deploy box
causes real problems — see docs/bots-architecture.md). This checks the three
things from the roadmap that most commonly break real print jobs:

  1. Embedded fonts    — the #1 cause of "looks fine here, wrong on their
                          printer" bugs. Any non-Base-14 font without an
                          embedded font program is a hard fail.
  2. Trim/bleed boxes   — missing TrimBox is a warning (MediaBox-only PDFs
                          are valid, just less precise); a BleedBox smaller
                          than the TrimBox is nonsensical and a hard fail.
  3. PDF/X OutputIntent — presence is checked (a warning if absent), not
                          full ISO conformance of the intent itself. This is
                          the explicit scope line between this service and
                          veraPDF; documented, not silently pretended away.

Plus basic structural sanity: the file opens, has pages, and isn't
encrypted in a way that would block printing.

The publisher's production settings (Publisher Setup › PDF preflight,
Colour & CMYK, Page size & bleed) arrive as `rules` and make these stricter:
a required OutputIntent / PDF/X version, the expected output profile, the
trim size and bleed, the effective resolution of placed images, and RGB
images in a CMYK job. With no rules the checks behave exactly as before.
"""
import base64
import io
import re

import pikepdf
from flask import Flask, request, jsonify

from accessibility import check_epub, check_html, check_pdf
from anonymize import anonymize
from cover import make_cover
from layout import check_layout

app = Flask(__name__)
app.config['MAX_CONTENT_LENGTH'] = 200 * 1024 * 1024  # 200MB — print-ready PDFs

# The 14 standard PDF fonts never need embedding — every PDF-compliant
# renderer/printer ships them. Matched case-insensitively against the
# BaseFont name (which often carries a subset tag prefix like "ABCDEF+").
BASE14 = {
    'helvetica', 'helvetica-bold', 'helvetica-oblique', 'helvetica-boldoblique',
    'courier', 'courier-bold', 'courier-oblique', 'courier-boldoblique',
    'times-roman', 'times-bold', 'times-italic', 'times-bolditalic',
    'symbol', 'zapfdingbats', 'arial', 'arial,bold', 'arial-bolditalicmt',
    'arialmt', 'timesnewromanpsmt',
}


def _strip_subset_tag(name):
    # Subsetted fonts are named "ABCDEF+RealName" (6 uppercase letters + '+').
    if len(name) > 7 and name[6] == '+' and name[:6].isupper() and name[:6].isalpha():
        return name[7:]
    return name


def check_fonts_embedded(pdf):
    """Returns (status, detail) — 'pass'/'fail' + list of unembedded fonts."""
    unembedded = set()
    for page in pdf.pages:
        resources = page.get('/Resources', {})
        fonts = resources.get('/Font', {})
        for _, font in dict(fonts).items():
            try:
                base_font = str(font.get('/BaseFont', ''))
            except Exception:
                continue
            clean_name = _strip_subset_tag(base_font.lstrip('/'))
            if clean_name.lower() in BASE14:
                continue
            descriptor = font.get('/FontDescriptor')
            if descriptor is None:
                # Composite (Type0) fonts nest the descriptor under DescendantFonts.
                descendants = font.get('/DescendantFonts')
                if descendants:
                    try:
                        descriptor = descendants[0].get('/FontDescriptor')
                    except Exception:
                        descriptor = None
            embedded = descriptor is not None and any(
                k in descriptor for k in ('/FontFile', '/FontFile2', '/FontFile3')
            )
            if not embedded:
                unembedded.add(clean_name or '(unnamed font)')

    if unembedded:
        return 'fail', f'{len(unembedded)} font(s) not embedded: {", ".join(sorted(unembedded))}'
    return 'pass', 'All non-standard fonts are embedded'


MM = 72 / 25.4  # PDF points per millimetre

DEFAULT_RULES = {
    'pdfxStandard': 'NONE',          # NONE | PDF_X_1A | PDF_X_3 | PDF_X_4
    'outputIntent': 'RECOMMENDED',   # REQUIRED | RECOMMENDED
    'iccProfile': None,              # {'label': str, 'match': [lowercase fragments]}
    'checkTrimSize': False, 'trimWidthMm': None, 'trimHeightMm': None,
    'requireBleed': False, 'bleedMm': 0,
    'minImageDpi': 0,
    'cmykRequired': False,
}

PDFX_PREFIX = {'PDF_X_1A': 'PDF/X-1', 'PDF_X_3': 'PDF/X-3', 'PDF_X_4': 'PDF/X-4'}
PDFX_LABEL = {'PDF_X_1A': 'PDF/X-1a', 'PDF_X_3': 'PDF/X-3', 'PDF_X_4': 'PDF/X-4'}


def _box(page, name):
    box = page.get(name)
    if box is None:
        return None
    try:
        return [float(v) for v in box]
    except (ValueError, TypeError):
        return None


def check_trim_size(pdf, rules):
    """Every page's TrimBox (MediaBox when absent) matches the journal's
    trim size within 1 mm, either orientation."""
    want_w, want_h = rules['trimWidthMm'], rules['trimHeightMm']
    wrong = []
    for i, page in enumerate(pdf.pages, 1):
        box = _box(page, '/TrimBox') or _box(page, '/MediaBox')
        if not box:
            continue
        w, h = abs(box[2] - box[0]) / MM, abs(box[3] - box[1]) / MM
        fits = (abs(w - want_w) <= 1 and abs(h - want_h) <= 1) or (abs(w - want_h) <= 1 and abs(h - want_w) <= 1)
        if not fits:
            wrong.append((i, w, h))
    if wrong:
        i, w, h = wrong[0]
        more = f' (and {len(wrong) - 1} more page(s))' if len(wrong) > 1 else ''
        return 'fail', f'Page {i} is {w:.0f} × {h:.0f} mm; the journal trim size is {want_w:g} × {want_h:g} mm{more}'
    return 'pass', f'Every page is {want_w:g} × {want_h:g} mm'


def check_bleed(pdf, rules):
    """BleedBox extends at least `bleedMm` beyond the TrimBox on every side."""
    need = rules['bleedMm'] * MM - 0.5  # half-point tolerance for rounding
    short = 0
    for page in pdf.pages:
        trim = _box(page, '/TrimBox')
        bleed = _box(page, '/BleedBox')
        if not trim or not bleed:
            short += 1
            continue
        if min(trim[0] - bleed[0], trim[1] - bleed[1], bleed[2] - trim[2], bleed[3] - trim[3]) < need:
            short += 1
    if short:
        return 'fail', f'{short} page(s) have less than {rules["bleedMm"]:g} mm bleed (or no TrimBox/BleedBox)'
    return 'pass', f'At least {rules["bleedMm"]:g} mm bleed on every page'


def check_pdfx_version(pdf, rules):
    expected = rules['pdfxStandard']
    declared = None
    try:
        declared = str(pdf.docinfo.get('/GTS_PDFXVersion', '') or '') or None
    except Exception:
        declared = None
    if not declared:
        try:
            with pdf.open_metadata() as meta:
                declared = meta.get('pdfxid:GTS_PDFXVersion') or meta.get('pdfx:GTS_PDFXVersion')
        except Exception:
            declared = None
    label = PDFX_LABEL[expected]
    if not declared:
        return 'fail', f'The PDF does not declare {label} conformance (no GTS_PDFXVersion)'
    if not declared.upper().startswith(PDFX_PREFIX[expected].upper()):
        return 'fail', f'The PDF declares {declared}; the journal requires {label}'
    return 'pass', f'Declares {declared}'


def _image_colour(doc, xref):
    """'RGB' | 'CMYK' | 'GRAY' | None for an image XObject."""
    try:
        kind, value = doc.xref_get_key(xref, 'ColorSpace')
        # Often an indirect reference ("7 0 R") to the real array, e.g.
        # [/ICCBased 8 0 R] — follow it.
        if kind == 'xref' and value:
            value = doc.xref_object(int(value.split()[0]), compressed=True)
    except Exception:
        return None
    v = value or ''
    if 'DeviceCMYK' in v:
        return 'CMYK'
    if 'DeviceRGB' in v or 'CalRGB' in v:
        return 'RGB'
    if 'DeviceGray' in v or 'CalGray' in v:
        return 'GRAY'
    if 'ICCBased' in v:
        # [/ICCBased N 0 R] — the profile stream's /N is the component count.
        m = re.search(r'(\d+)\s+0\s+R', v)
        if m:
            try:
                n = doc.xref_get_key(int(m.group(1)), 'N')[1]
                return {'1': 'GRAY', '3': 'RGB', '4': 'CMYK'}.get(n)
            except Exception:
                return None
    return None


def check_images(pdf_bytes, rules):
    """Effective resolution of every placed image (pixels ÷ placed size) and,
    for CMYK jobs, RGB images. Returns a list of (id, label, status, detail)."""
    import fitz  # PyMuPDF — already used by the anonymizer

    results = []
    low, rgb, total = [], 0, 0
    with fitz.open(stream=pdf_bytes, filetype='pdf') as doc:
        seen = set()
        for pno, page in enumerate(doc, 1):
            for img in page.get_images(full=True):
                xref, width, height = img[0], img[2], img[3]
                if xref not in seen:
                    seen.add(xref)
                    total += 1
                    if _image_colour(doc, xref) == 'RGB':
                        rgb += 1
                if rules['minImageDpi']:
                    for rect in page.get_image_rects(xref):
                        if rect.width <= 0 or rect.height <= 0:
                            continue
                        dpi = min(width / (rect.width / 72), height / (rect.height / 72))
                        if dpi + 0.5 < rules['minImageDpi']:
                            low.append((pno, round(dpi)))

    if rules['minImageDpi']:
        if low:
            worst = min(low, key=lambda x: x[1])
            results.append(('image_resolution', 'Image resolution', 'fail',
                            f'{len(low)} placed image(s) below {rules["minImageDpi"]} dpi — lowest is {worst[1]} dpi on page {worst[0]}'))
        else:
            results.append(('image_resolution', 'Image resolution', 'pass',
                            f'All {total} image(s) are at least {rules["minImageDpi"]} dpi as placed' if total else 'No images'))

    if rules['cmykRequired']:
        if rgb and rules['pdfxStandard'] == 'PDF_X_1A':
            results.append(('image_colour', 'Image colour', 'fail',
                            f'{rgb} RGB image(s) — PDF/X-1a allows CMYK and greyscale only'))
        elif rgb:
            results.append(('image_colour', 'Image colour', 'warn',
                            f'{rgb} RGB image(s) — the printer will convert them using the output profile; check colours on the proof'))
        else:
            results.append(('image_colour', 'Image colour', 'pass', 'No RGB images' if total else 'No images'))
    return results


def check_boxes(pdf):
    """TrimBox/BleedBox presence and sanity, worst-case across all pages."""
    missing_trim = 0
    bad_bleed = 0
    for page in pdf.pages:
        trim = page.get('/TrimBox') or page.get('/MediaBox')
        if '/TrimBox' not in page:
            missing_trim += 1
        bleed = page.get('/BleedBox')
        if bleed is not None and trim is not None:
            try:
                bx0, by0, bx1, by1 = [float(v) for v in bleed]
                tx0, ty0, tx1, ty1 = [float(v) for v in trim]
                if bx0 > tx0 or by0 > ty0 or bx1 < tx1 or by1 < ty1:
                    bad_bleed += 1
            except (ValueError, TypeError):
                pass

    if bad_bleed:
        return 'fail', f'{bad_bleed} page(s) have a BleedBox smaller than the TrimBox'
    if missing_trim:
        return 'warn', f'{missing_trim} page(s) have no explicit TrimBox (falls back to MediaBox)'
    return 'pass', 'TrimBox present and BleedBox (where set) encloses it on every page'


def check_pdfx_intent(pdf, rules=None):
    rules = rules or DEFAULT_RULES
    missing = 'fail' if rules['outputIntent'] == 'REQUIRED' else 'warn'
    intents = pdf.Root.get('/OutputIntents')
    if not intents:
        if missing == 'fail':
            return 'fail', 'No PDF/X OutputIntent declared — the journal requires one'
        return 'warn', 'No PDF/X OutputIntent declared — not all printers require this, confirm with yours'
    for intent in intents:
        try:
            if str(intent.get('/S', '')).lstrip('/') != 'GTS_PDFX':
                continue
            ident = ' '.join(str(intent.get(k, '')) for k in ('/OutputConditionIdentifier', '/OutputCondition', '/Info'))
            shown = str(intent.get('/OutputConditionIdentifier', '')) or 'unspecified'
            icc = rules.get('iccProfile')
            if icc and icc.get('match') and not any(m in ident.lower() for m in icc['match']):
                return 'warn', f'OutputIntent is {shown}; the journal prints to {icc["label"]} — check with the printer'
            return 'pass', f'PDF/X OutputIntent present ({shown})'
        except Exception:
            continue
    return missing, 'OutputIntent present but not tagged GTS_PDFX'


def check_print_permission(pdf):
    if not pdf.is_encrypted:
        return 'pass', 'Not encrypted'
    try:
        allowed = pdf.allow.print_lowres or pdf.allow.print_highres
    except Exception:
        return 'warn', 'Encrypted — could not determine print permission'
    return ('pass', 'Encrypted but printing is permitted') if allowed else \
           ('fail', 'Encrypted with printing disallowed')


def run_preflight(pdf_bytes, rules=None):
    rules = {**DEFAULT_RULES, **(rules or {})}
    checks = []

    def add(check_id, label, status, detail):
        checks.append({'id': check_id, 'label': label, 'status': status, 'detail': detail})

    try:
        pdf = pikepdf.open(io.BytesIO(pdf_bytes))
    except Exception as e:
        add('integrity', 'File integrity', 'fail', f'PDF could not be opened: {e}')
        return {'status': 'fail', 'checks': checks}

    page_count = len(pdf.pages)
    if page_count == 0:
        add('integrity', 'File integrity', 'fail', 'PDF has zero pages')
    else:
        add('integrity', 'File integrity', 'pass', f'{page_count} page(s), opens cleanly')

        for check_id, label, fn in [
            ('fonts', 'Embedded fonts', check_fonts_embedded),
            ('boxes', 'Trim/bleed boxes', check_boxes),
            ('pdfx', 'PDF/X OutputIntent', lambda p: check_pdfx_intent(p, rules)),
            ('print_permission', 'Print permission', check_print_permission),
        ]:
            status, detail = fn(pdf)
            add(check_id, label, status, detail)

        if rules['pdfxStandard'] in PDFX_PREFIX:
            add('pdfx_version', 'PDF/X standard', *check_pdfx_version(pdf, rules))
        if rules['checkTrimSize'] and rules['trimWidthMm'] and rules['trimHeightMm']:
            add('trim_size', 'Trim size', *check_trim_size(pdf, rules))
        if rules['requireBleed'] and rules['bleedMm']:
            add('bleed', 'Bleed', *check_bleed(pdf, rules))
        if rules['minImageDpi'] or rules['cmykRequired']:
            try:
                for check_id, label, status, detail in check_images(pdf_bytes, rules):
                    add(check_id, label, status, detail)
            except Exception as e:  # noqa: BLE001 — a reader problem isn't the PDF's fault
                add('images', 'Images', 'warn', f'Images could not be inspected: {e}')

    statuses = [c['status'] for c in checks]
    overall = 'fail' if 'fail' in statuses else ('warn' if 'warn' in statuses else 'pass')
    return {'status': overall, 'checks': checks}


@app.route('/health')
def health():
    return jsonify({'status': 'ok', 'tool': 'pdf-preflight'})


@app.route('/preflight', methods=['POST'])
def preflight():
    data = request.get_json(silent=True) or {}
    pdf_b64 = data.get('pdf')
    if not pdf_b64:
        return jsonify({'error': 'Missing "pdf" (base64-encoded) in request body'}), 400
    try:
        pdf_bytes = base64.b64decode(pdf_b64)
    except Exception:
        return jsonify({'error': 'Invalid base64 in "pdf" field'}), 400

    rules = data.get('rules') if isinstance(data.get('rules'), dict) else None
    try:
        report = run_preflight(pdf_bytes, rules)
        return jsonify({'report': report})
    except Exception as e:  # noqa: BLE001 — surface everything to the worker
        return jsonify({'error': str(e)}), 500


def _file(field):
    data = request.get_json(silent=True) or {}
    try:
        return base64.b64decode(data.get(field) or '') or None, data
    except Exception:
        return None, data


@app.route('/layout', methods=['POST'])
def layout_route():
    pdf, _ = _file('pdf')
    if not pdf:
        return jsonify({'error': 'Missing "pdf" (base64-encoded) in request body'}), 400
    try:
        return jsonify({'report': check_layout(pdf)})
    except Exception as e:  # noqa: BLE001
        return jsonify({'error': str(e)}), 500


@app.route('/accessibility', methods=['POST'])
def accessibility_route():
    data, body = _file('file')
    check = {'pdf': check_pdf, 'html': check_html, 'epub': check_epub}.get(body.get('kind'))
    if not data or not check:
        return jsonify({'error': 'Send "file" (base64-encoded) and "kind" (pdf, html or epub)'}), 400
    try:
        return jsonify({'report': check(data)})
    except Exception as e:  # noqa: BLE001
        return jsonify({'error': str(e)}), 500


@app.route('/cover', methods=['POST'])
def cover_route():
    image, body = _file('image')
    needed = ('pages', 'caliperUm', 'trimWidthMm', 'trimHeightMm', 'bleedMm', 'journal', 'issueLine')
    if any(body.get(k) is None for k in needed):
        return jsonify({'error': 'Missing one of: ' + ', '.join(needed)}), 400
    try:
        pdf, report = make_cover(body, image)
    except Exception as e:  # noqa: BLE001
        return jsonify({'error': str(e)}), 500
    return jsonify({'pdf': base64.b64encode(pdf).decode(), 'report': report})


@app.route('/merge', methods=['POST'])
def merge():
    """Concatenate PDFs in order (Issue Assembler: ToC + articles → one file).

    Body: {"pdfs": [<base64>, ...]} → {"pdf": <base64>, "pageCount": n}
    """
    data = request.get_json(silent=True) or {}
    pdfs_b64 = data.get('pdfs')
    if not pdfs_b64 or not isinstance(pdfs_b64, list):
        return jsonify({'error': 'Missing "pdfs" (list of base64 PDFs) in request body'}), 400

    try:
        merged = pikepdf.Pdf.new()
        for i, b64 in enumerate(pdfs_b64):
            try:
                part = pikepdf.open(io.BytesIO(base64.b64decode(b64)))
            except Exception as e:
                return jsonify({'error': f'PDF #{i + 1} is unreadable: {e}'}), 400
            merged.pages.extend(part.pages)

        if len(merged.pages) == 0:
            return jsonify({'error': 'Merged document has no pages'}), 400

        out = io.BytesIO()
        merged.save(out)
        return jsonify({
            'pdf': base64.b64encode(out.getvalue()).decode(),
            'pageCount': len(merged.pages),
        })
    except Exception as e:  # noqa: BLE001 — surface everything to the worker
        return jsonify({'error': str(e)}), 500


if __name__ == '__main__':
    app.run(host='0.0.0.0', port=4200)


@app.route('/anonymize', methods=['POST'])
def anonymize_route():
    """Blind-review copy of a manuscript (see anonymize.py).

    Body: {"file": <base64>, "kind": "docx"|"odt"|"pdf"|"latex"|"markdown"|"rtf"|"zip",
           "people": [{"given", "family", "name", "email", "orcid", "affiliation"}, ...]}
    → {"status": "done", "file": <base64>, "report": {...}}
    | {"status": "unsupported"|"error", "report": {"reason": ...}}
    A file that can't be processed is a 200 with a status, not an HTTP error:
    it's an outcome the editor needs to see, not a failure to retry.
    """
    data = request.get_json(silent=True) or {}
    if not data.get('file') or not data.get('kind'):
        return jsonify({'error': 'Missing "file" (base64) or "kind" in request body'}), 400
    try:
        raw = base64.b64decode(data['file'])
    except Exception:
        return jsonify({'error': 'Invalid base64 in "file" field'}), 400
    try:
        status, out, report = anonymize(raw, data['kind'], data.get('people') or [])
    except Exception as e:  # noqa: BLE001 — damaged file etc.
        return jsonify({'status': 'error', 'report': {'reason': f'The file could not be processed: {e}'}})
    body = {'status': status, 'report': report}
    if out is not None:
        body['file'] = base64.b64encode(out).decode('ascii')
    return jsonify(body)
