"""Journal-specific preflight rules (production settings): trim size, bleed,
PDF/X version, required OutputIntent, placed-image resolution and RGB images.

Run: python -m pytest services/preflight/test_rules.py -q
"""
import io

import fitz
import pikepdf
from PIL import Image

from server import MM, run_preflight

A4 = (210 * MM, 297 * MM)


def _pdf(size=A4, bleed_mm=None, pdfx=None, intent=None):
    pdf = pikepdf.new()
    page = pdf.add_blank_page(page_size=size)
    page.TrimBox = pikepdf.Array([0, 0, *size])
    if bleed_mm is not None:
        b = bleed_mm * MM
        page.MediaBox = pikepdf.Array([-b, -b, size[0] + b, size[1] + b])
        page.BleedBox = pikepdf.Array([-b, -b, size[0] + b, size[1] + b])
    if pdfx:
        pdf.docinfo['/GTS_PDFXVersion'] = pdfx
    if intent:
        pdf.Root.OutputIntents = pikepdf.Array([pikepdf.Dictionary({
            '/Type': pikepdf.Name('/OutputIntent'), '/S': pikepdf.Name('/GTS_PDFX'),
            '/OutputConditionIdentifier': pikepdf.String(intent),
        })])
    buf = io.BytesIO()
    pdf.save(buf)
    return buf.getvalue()


def _pdf_with_image(px=100, placed_pt=72, mode='RGB'):
    """One px×px image placed at placed_pt points → dpi = px / (placed_pt / 72)."""
    img = Image.new(mode, (px, px), color=(200, 30, 30) if mode == 'RGB' else 128)
    png = io.BytesIO()
    img.save(png, format='PNG')
    doc = fitz.open()
    page = doc.new_page(width=A4[0], height=A4[1])
    page.insert_image(fitz.Rect(50, 50, 50 + placed_pt, 50 + placed_pt), stream=png.getvalue())
    data = doc.tobytes()
    doc.close()
    return data


def _check(report, check_id):
    return next((c for c in report['checks'] if c['id'] == check_id), None)


def test_defaults_add_no_new_checks():
    report = run_preflight(_pdf())
    ids = {c['id'] for c in report['checks']}
    assert not ids & {'trim_size', 'bleed', 'pdfx_version', 'image_resolution', 'image_colour'}
    assert _check(report, 'pdfx')['status'] == 'warn'  # missing intent is only a warning by default


def test_trim_size():
    rules = {'checkTrimSize': True, 'trimWidthMm': 210, 'trimHeightMm': 297}
    assert _check(run_preflight(_pdf(), rules), 'trim_size')['status'] == 'pass'
    letter = run_preflight(_pdf(size=(612, 792)), rules)
    assert _check(letter, 'trim_size')['status'] == 'fail'
    assert letter['status'] == 'fail'


def test_bleed():
    rules = {'requireBleed': True, 'bleedMm': 3}
    assert _check(run_preflight(_pdf(bleed_mm=3), rules), 'bleed')['status'] == 'pass'
    assert _check(run_preflight(_pdf(bleed_mm=1), rules), 'bleed')['status'] == 'fail'
    assert _check(run_preflight(_pdf(), rules), 'bleed')['status'] == 'fail'


def test_pdfx_version():
    rules = {'pdfxStandard': 'PDF_X_4'}
    assert _check(run_preflight(_pdf(pdfx='PDF/X-4'), rules), 'pdfx_version')['status'] == 'pass'
    assert _check(run_preflight(_pdf(pdfx='PDF/X-1a:2001'), rules), 'pdfx_version')['status'] == 'fail'
    assert _check(run_preflight(_pdf(), rules), 'pdfx_version')['status'] == 'fail'


def test_required_output_intent_and_profile_match():
    rules = {'outputIntent': 'REQUIRED', 'iccProfile': {'label': 'FOGRA39', 'match': ['fogra39']}}
    assert _check(run_preflight(_pdf(), rules), 'pdfx')['status'] == 'fail'
    assert _check(run_preflight(_pdf(intent='FOGRA39'), rules), 'pdfx')['status'] == 'pass'
    assert _check(run_preflight(_pdf(intent='CGATS TR 001'), rules), 'pdfx')['status'] == 'warn'


def test_placed_image_resolution():
    rules = {'minImageDpi': 300}
    # 100 px over 1 inch = 100 dpi → fail; 600 px over 1 inch = 600 dpi → pass.
    low = run_preflight(_pdf_with_image(px=100, placed_pt=72), rules)
    assert _check(low, 'image_resolution')['status'] == 'fail'
    assert '100 dpi' in _check(low, 'image_resolution')['detail']
    assert _check(run_preflight(_pdf_with_image(px=600, placed_pt=72), rules), 'image_resolution')['status'] == 'pass'


def test_rgb_images_for_cmyk_jobs():
    warn = run_preflight(_pdf_with_image(mode='RGB'), {'cmykRequired': True})
    assert _check(warn, 'image_colour')['status'] == 'warn'
    x1a = run_preflight(_pdf_with_image(mode='RGB'), {'cmykRequired': True, 'pdfxStandard': 'PDF_X_1A'})
    assert _check(x1a, 'image_colour')['status'] == 'fail'
    grey = run_preflight(_pdf_with_image(mode='L'), {'cmykRequired': True})
    assert _check(grey, 'image_colour')['status'] == 'pass'
