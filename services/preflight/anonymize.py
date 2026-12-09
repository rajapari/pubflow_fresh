"""Anonymizer for double-blind peer review.

Produces a copy of a manuscript with the authors' identities removed:
names (in the common citation forms), email addresses, ORCID iDs and
affiliations are replaced in the text, and the file's own metadata
(document author, "last modified by", company, tracked-change and comment
authors, PDF info/XMP) is cleared.

Automatic redaction can't be perfect — a self-citation written as "in our
earlier work [12]" carries no name to find. So the report also lists every
remaining stand-alone occurrence of an author's surname for an editor to
check, and the app lets an editor replace the copy with their own.

Supported: DOCX, ODT, PDF (true redaction via PyMuPDF — the text is removed,
not just covered), LaTeX, Markdown/plain text, RTF, and ZIP bundles of
those. Old binary .doc and 7-Zip archives are reported as unsupported.
"""
import io
import re
import zipfile

from lxml import etree

try:
    import pymupdf
except ImportError:  # the PDF path reports itself unsupported without it
    pymupdf = None

# Word boundaries for names. Superscript digits are "word" characters to
# Python's regex, but on a title page they're affiliation markers
# ("Jane Doe¹") — they must end a name, not extend it.
SUPERSCRIPTS = '¹²³⁰-⁹'   # ¹ ² ³ and ⁰–⁹
END = r'(?!(?![%s])[\w@])' % SUPERSCRIPTS
START = r'(?<![\w@.])'

REPL = {'name': '[Author]', 'email': '[Email]', 'orcid': '[ORCID]', 'affiliation': '[Affiliation]'}
ANON = 'Anonymous'


class Unsupported(Exception):
    pass


# ── What to look for ──────────────────────────────────────────────────────

def _split_name(person):
    given = (person.get('given') or '').strip()
    family = (person.get('family') or '').strip()
    if not family and person.get('name'):
        name = ' '.join(person['name'].split())
        if ',' in name:
            family, given = [s.strip() for s in name.split(',', 1)]
        else:
            parts = name.split(' ')
            family, given = parts[-1], ' '.join(parts[:-1])
    return given, family


def name_variants(given, family):
    """Name forms as they appear in manuscripts and reference lists."""
    if not family:
        return []
    out = {family + ', ' + given if given else None, given + ' ' + family if given else None}
    words = [w for w in re.split(r'[\s-]+', given) if w]
    if words:
        initials_dot = ' '.join(w[0] + '.' for w in words)
        initials_tight = ''.join(w[0] + '.' for w in words)
        initials_bare = ''.join(w[0] for w in words)
        out |= {
            initials_dot + ' ' + family, initials_tight + ' ' + family,
            words[0][0] + '. ' + family,
            family + ', ' + initials_dot, family + ', ' + initials_tight,
            family + ' ' + initials_bare,           # Vancouver: "Doe JA"
        }
        if len(words) > 1:
            out.add(words[0] + ' ' + family)          # "Ana López" for "Ana María López"
            out.add(family + ' ' + words[0][0])       # Vancouver, first initial only: "López A"
    return sorted((v for v in out if v), key=len, reverse=True)


class Redactor:
    """Compiled patterns for one manuscript's authors."""

    def __init__(self, people):
        self.terms = []        # (category, literal) — literals also feed PDF search
        self.surnames = set()
        for p in people or []:
            given, family = _split_name(p)
            for v in name_variants(given, family):
                self.terms.append(('name', v))
            if family and len(family) >= 3:
                self.surnames.add(family)
            for key in ('email', 'orcid', 'affiliation'):
                val = ' '.join((p.get(key) or '').split())
                if key == 'orcid':
                    m = re.search(r'\d{4}-\d{4}-\d{4}-\d{3}[\dX]', val)
                    val = m.group(0) if m else ''
                if key == 'affiliation' and len(val) < 6:
                    val = ''
                if val:
                    self.terms.append((key, val))
        # Longest first so "Ana María López" wins over "A. López".
        self.terms.sort(key=lambda t: len(t[1]), reverse=True)
        self.counts = {k: 0 for k in REPL}
        if self.terms:
            alts = []
            for cat, lit in self.terms:
                body = r'\s+'.join(re.escape(w) for w in lit.split(' '))
                alts.append('(?P<%s_%d>%s)' % (cat, len(alts), body))
            self.pattern = re.compile(START + '(?:' + '|'.join(alts) + ')' + END, re.IGNORECASE)
        else:
            self.pattern = None

    def matches(self, text):
        """(start, end, replacement) for every identifier in text."""
        if not self.pattern or not text:
            return []
        out = []
        for m in self.pattern.finditer(text):
            cat = m.lastgroup.split('_')[0]
            self.counts[cat] += 1
            out.append((m.start(), m.end(), REPL[cat]))
        return out

    def sub(self, text):
        if not text:
            return text
        for start, end, repl in reversed(self.matches(text)):
            text = text[:start] + repl + text[end:]
        return text


def residual_surnames(redactor, texts):
    """Surnames still present on their own (e.g. "Doe (2020)") — for an editor
    to check, not auto-removed: a common surname may be someone else."""
    found = []
    for surname in sorted(redactor.surnames):
        rx = re.compile(r'(?<!\w)' + re.escape(surname) + END)
        count, examples = 0, []
        for text in texts:
            for m in rx.finditer(text):
                count += 1
                if len(examples) < 3:
                    snippet = ' '.join(text[max(0, m.start() - 40):m.end() + 40].split())
                    examples.append(snippet)
        if count:
            found.append({'term': surname, 'count': count, 'examples': examples})
    return found


# ── Text spread across several XML nodes (a word split over runs) ─────────

def rewrite_segments(segments, redactor):
    """segments: list of (get, set) pairs in reading order. Matches may span
    segments; each replacement goes where its match starts."""
    texts = [get() or '' for get, _ in segments]
    joined = ''.join(texts)
    found = redactor.matches(joined)
    if not found:
        return joined
    out, pos, mi = [], 0, 0
    for text in texts:
        piece = []
        for ch in text:
            while mi < len(found) and pos >= found[mi][1]:
                mi += 1
            if mi < len(found) and found[mi][0] <= pos < found[mi][1]:
                if pos == found[mi][0]:
                    piece.append(found[mi][2])
            else:
                piece.append(ch)
            pos += 1
        out.append(''.join(piece))
    for (_, setter), new in zip(segments, out):
        setter(new)
    return ''.join(out)


W = '{http://schemas.openxmlformats.org/wordprocessingml/2006/main}'
XML_SPACE = '{http://www.w3.org/XML/1998/namespace}space'


def _clear_author_attrs(root):
    for el in root.iter():
        if not isinstance(el.tag, str):
            continue
        for key in list(el.attrib):
            local = key.rsplit('}', 1)[-1]
            if local == 'author':
                el.set(key, ANON)
            elif local == 'initials':
                el.set(key, 'A')
            elif local in ('userId', 'providerId'):
                el.set(key, '')


def _docx_part(xml, redactor, texts):
    root = etree.fromstring(xml)
    _clear_author_attrs(root)
    for p in root.iter(W + 'p'):
        ts = [t for t in p.iter(W + 't')
              if next(t.iterancestors(W + 'p'), None) is p]
        if not ts:
            continue

        def make(t):
            def setter(v):
                t.text = v
                if v != v.strip():
                    t.set(XML_SPACE, 'preserve')
            return (lambda: t.text, setter)
        texts.append(rewrite_segments([make(t) for t in ts], redactor))
    return etree.tostring(root, xml_declaration=True, encoding='UTF-8', standalone=True)


def _props(xml, clear_tags, drop_children=False):
    root = etree.fromstring(xml)
    if drop_children:
        for child in list(root):
            root.remove(child)
    for el in root.iter():
        if isinstance(el.tag, str) and el.tag.rsplit('}', 1)[-1] in clear_tags:
            el.text = ''
    return etree.tostring(root, xml_declaration=True, encoding='UTF-8', standalone=True)


def _rels(xml, redactor):
    root = etree.fromstring(xml)
    for rel in root:
        target = rel.get('Target', '')
        if rel.get('TargetMode') == 'External':
            if target.lower().startswith('file:'):
                rel.set('Target', 'file:///template.dotx')   # paths carry user names
            elif redactor.matches(target):
                rel.set('Target', 'mailto:anonymous@invalid' if target.lower().startswith('mailto:') else 'https://example.invalid/')
    return etree.tostring(root, xml_declaration=True, encoding='UTF-8', standalone=True)


def anonymize_docx(data, redactor, report):
    texts = []
    src = zipfile.ZipFile(io.BytesIO(data))
    if 'word/vbaProject.bin' in src.namelist():
        raise Unsupported('macro-enabled Word file')
    out = io.BytesIO()
    with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED) as dst:
        for info in src.infolist():
            body = src.read(info.filename)
            name = info.filename
            if name == 'docProps/core.xml':
                body = _props(body, {'creator', 'lastModifiedBy'})
                report['metadataCleared'].append('document author / last modified by')
            elif name == 'docProps/app.xml':
                body = _props(body, {'Company', 'Manager'})
                report['metadataCleared'].append('company / manager')
            elif name == 'docProps/custom.xml':
                body = _props(body, set(), drop_children=True)
                report['metadataCleared'].append('custom document properties')
            elif name.endswith('.rels'):
                body = _rels(body, redactor)
            elif name.startswith('word/') and name.endswith('.xml'):
                body = _docx_part(body, redactor, texts)
            dst.writestr(info, body)
    report['metadataCleared'].append('tracked-change and comment authors')
    return out.getvalue(), texts


TEXT_NS = 'urn:oasis:names:tc:opendocument:xmlns:text:1.0'
DC_NS = 'http://purl.org/dc/elements/1.1/'
META_NS = 'urn:oasis:names:tc:opendocument:xmlns:meta:1.0'
ODT_BLOCKS = {'{%s}p' % TEXT_NS, '{%s}h' % TEXT_NS}


def _odt_segments(el, top=True):
    """Text pieces of one paragraph, in order, excluding nested paragraphs
    (footnotes, frames) which are processed on their own."""
    segs = []
    if el.text is not None or top:
        segs.append((lambda e=el: e.text, lambda v, e=el: setattr(e, 'text', v)))
    for child in el:
        if isinstance(child.tag, str) and child.tag not in ODT_BLOCKS:
            segs.extend(_odt_segments(child, top=False))
        if child.tail is not None:
            segs.append((lambda c=child: c.tail, lambda v, c=child: setattr(c, 'tail', v)))
    return segs


def _odt_part(xml, redactor, texts):
    root = etree.fromstring(xml)
    for el in root.iter('{%s}creator' % DC_NS):
        el.text = ANON
    for el in root.iter():
        if el.tag in ODT_BLOCKS:
            texts.append(rewrite_segments(_odt_segments(el), redactor))
    return etree.tostring(root, xml_declaration=True, encoding='UTF-8')


def anonymize_odt(data, redactor, report):
    texts = []
    src = zipfile.ZipFile(io.BytesIO(data))
    out = io.BytesIO()
    with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED) as dst:
        for info in src.infolist():
            body = src.read(info.filename)
            if info.filename == 'meta.xml':
                root = etree.fromstring(body)
                for el in root.iter():
                    if not isinstance(el.tag, str):
                        continue
                    if el.tag in ('{%s}creator' % DC_NS, '{%s}initial-creator' % META_NS):
                        el.text = ''
                    elif el.tag == '{%s}user-defined' % META_NS:
                        el.getparent().remove(el)
                body = etree.tostring(root, xml_declaration=True, encoding='UTF-8')
                report['metadataCleared'].append('document author / custom properties')
            elif info.filename in ('content.xml', 'styles.xml'):
                body = _odt_part(body, redactor, texts)
            # mimetype must stay first and stored — copying the original
            # ZipInfo keeps both.
            dst.writestr(info, body)
    report['metadataCleared'].append('tracked-change and comment authors')
    return out.getvalue(), texts


LATEX_IDENTITY_CMDS = ('author', 'affiliation', 'affil', 'address', 'email', 'orcid', 'thanks', 'institute', 'authorrunning')


def _blank_latex_commands(tex):
    out, i = [], 0
    rx = re.compile(r'\\(%s)\*?\s*(\[[^\]]*\])?\s*\{' % '|'.join(LATEX_IDENTITY_CMDS))
    while True:
        m = rx.search(tex, i)
        if not m:
            out.append(tex[i:])
            return ''.join(out)
        depth, j = 1, m.end()
        while j < len(tex) and depth:
            if tex[j] == '\\':
                j += 2
                continue
            depth += {'{': 1, '}': -1}.get(tex[j], 0)
            j += 1
        out.append(tex[i:m.start()] + '\\%s{%s}' % (m.group(1), ANON if m.group(1) in ('author', 'authorrunning') else ''))
        i = j


def anonymize_text(data, redactor, kind):
    text = data.decode('utf-8', errors='replace')
    if kind == 'latex':
        text = _blank_latex_commands(text)
    elif kind == 'markdown' and text.startswith('---'):
        end = text.find('\n---', 3)
        if end > 0:
            front = re.sub(r'(?mi)^(\s*(?:author|authors|affiliation|email|orcid)\s*:).*$', r'\1 ' + ANON, text[:end])
            text = front + text[end:]
    text = redactor.sub(text)
    return text.encode('utf-8'), [text]


def anonymize_rtf(data, redactor, report):
    text = data.decode('latin-1')
    text = re.sub(r'\{\\(author|operator|company|manager|doccomm)\b[^{}]*\}', '', text)
    report['metadataCleared'].append('document author / operator / company')
    report['notes'].append('RTF: names written with accented characters may be encoded and missed — check the residual list.')
    text = redactor.sub(text)
    return text.encode('latin-1'), [text]


def anonymize_pdf(data, redactor, report):
    if pymupdf is None:
        raise Unsupported('PDF redaction library not installed')
    doc = pymupdf.open(stream=data, filetype='pdf')
    if doc.needs_pass:
        raise Unsupported('password-protected PDF')
    texts = []
    for page in doc:
        # Match on the page's words joined with single spaces — the same
        # whole-word patterns as every other format, and names broken
        # across a line end are still found. Whole words are redacted.
        words = page.get_text('words')
        joined, spans = '', []
        for w in words:
            if joined:
                joined += ' '
            spans.append((len(joined), len(joined) + len(w[4])))
            joined += w[4]
        for start, end, _ in redactor.matches(joined):
            for (ws, we), w in zip(spans, words):
                if ws < end and we > start:
                    page.add_redact_annot(pymupdf.Rect(w[:4]), fill=(0, 0, 0))
        for annot in page.annots() or []:
            annot.set_info(title=ANON)
            annot.update()
        page.apply_redactions(images=pymupdf.PDF_REDACT_IMAGE_NONE)
        texts.append(page.get_text())
    doc.set_metadata({})
    doc.del_xml_metadata()
    report['metadataCleared'].append('PDF document info and XMP metadata')
    report['metadataCleared'].append('annotation authors')
    return doc.tobytes(garbage=4, deflate=True, clean=True), texts


ZIP_MEMBER_KINDS = {'.tex': 'latex', '.ltx': 'latex', '.md': 'markdown', '.markdown': 'markdown',
                    '.txt': 'markdown', '.docx': 'docx', '.odt': 'odt', '.pdf': 'pdf', '.rtf': 'rtf'}


def anonymize_zip(data, redactor, report):
    texts = []
    src = zipfile.ZipFile(io.BytesIO(data))
    out = io.BytesIO()
    with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED) as dst:
        for info in src.infolist():
            body = src.read(info.filename)
            ext = '.' + info.filename.rsplit('.', 1)[-1].lower() if '.' in info.filename else ''
            kind = ZIP_MEMBER_KINDS.get(ext)
            if kind and not info.is_dir():
                try:
                    body, member_texts = anonymize_bytes(body, kind, redactor, report)
                    texts.extend(member_texts)
                except Unsupported as e:
                    report['notes'].append('%s left unchanged: %s' % (info.filename, e))
            if any(s.lower() in info.filename.lower() for s in redactor.surnames):
                report['notes'].append('A file name in the archive contains an author surname: %s' % info.filename)
            dst.writestr(info, body)
    return out.getvalue(), texts


def sniff(data):
    if data[:4] == b'PK\x03\x04':
        return 'zip'
    if data[:8] == bytes.fromhex('d0cf11e0a1b11ae1'):
        return 'ole'
    if data[:6] == bytes.fromhex('377abcaf271c'):
        return '7z'
    if data[:5] == b'%PDF-':
        return 'pdf'
    return None


def anonymize_bytes(data, kind, redactor, report):
    actual = sniff(data)
    if actual == 'ole':
        raise Unsupported('old binary Word (.doc) file')
    if actual == '7z':
        raise Unsupported('7-Zip archive')
    if kind in ('docx', 'odt', 'zip') and actual != 'zip':
        raise Unsupported('file contents are not a %s' % kind.upper())
    if kind == 'docx':
        return anonymize_docx(data, redactor, report)
    if kind == 'odt':
        return anonymize_odt(data, redactor, report)
    if kind == 'pdf':
        return anonymize_pdf(data, redactor, report)
    if kind == 'zip':
        return anonymize_zip(data, redactor, report)
    if kind == 'rtf':
        return anonymize_rtf(data, redactor, report)
    if kind in ('latex', 'markdown'):
        return anonymize_text(data, redactor, kind)
    raise Unsupported('format %s' % kind)


def anonymize(data, kind, people):
    """Returns (status, anonymized_bytes_or_None, report)."""
    redactor = Redactor(people)
    report = {'metadataCleared': [], 'notes': [], 'replaced': {}, 'residual': []}
    try:
        out, texts = anonymize_bytes(data, kind, redactor, report)
    except Unsupported as e:
        report['reason'] = str(e)
        return 'unsupported', None, report
    report['replaced'] = dict(redactor.counts)
    report['residual'] = residual_surnames(redactor, texts)
    report['metadataCleared'] = sorted(set(report['metadataCleared']))
    return 'done', out, report
