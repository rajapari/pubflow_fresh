"""Accessibility checks on finished files: the machine-checkable part of
PDF/UA (for PDF) and WCAG 2 / EPUB Accessibility (for HTML and EPUB).
Passing them doesn't prove a file accessible; failing them shows it isn't.
Advice only; the status is never 'fail'."""
import io
import re
import zipfile

import pikepdf
from lxml import etree, html

MAX_STRUCT = 20000
GENERIC_LINK = re.compile(r'^(click here|here|link|read more|more|this)$', re.I)
PLACEHOLDER_ALT = re.compile(r'^(image|img|picture|figure|photo|graphic)?[\s_-]*\d*$|\.(png|jpe?g|gif|svg|tiff?|eps)$', re.I)


class Report:
    def __init__(self):
        self.checks = []

    def add(self, check_id, label, problem, ok):
        self.checks.append({'id': check_id, 'label': label, 'status': 'warn' if problem else 'pass', 'detail': problem or ok})

    def out(self):
        return {'status': 'warn' if any(c['status'] == 'warn' for c in self.checks) else 'pass', 'checks': self.checks}


# ── PDF ──────────────────────────────────────────────────

def _struct_elements(root):
    tree = root.get('/StructTreeRoot')
    if tree is None:
        return
    stack, n = [tree.get('/K')], 0
    roles = dict(tree.get('/RoleMap') or {})
    while stack and n < MAX_STRUCT:
        k = stack.pop()
        if isinstance(k, pikepdf.Array):
            stack.extend(k)
        elif isinstance(k, pikepdf.Dictionary):
            n += 1
            if '/S' in k:
                s = str(k['/S'])
                yield str(roles.get(s, s)).lstrip('/'), k
            if '/K' in k:
                stack.append(k['/K'])


def check_pdf(data):
    r = Report()
    try:
        pdf = pikepdf.open(io.BytesIO(data))
    except Exception as e:
        r.add('open', 'File', f'The PDF could not be opened: {e}', '')
        return r.out()
    root = pdf.Root
    marked = bool((root.get('/MarkInfo') or {}).get('/Marked', False)) and '/StructTreeRoot' in root
    r.add('tagged', 'Tagged for screen readers',
          None if marked else 'Not tagged, so a screen reader can\'t tell headings, lists and tables apart or read in the right order',
          'Yes')
    lang = str(root.get('/Lang') or '')
    r.add('language', 'Language', None if lang else 'No language is set, so a screen reader may use the wrong voice', lang)

    # Read before the XMP: closing that rewrites the document info.
    title = str(pdf.docinfo.get('/Title') or '')
    try:
        with pdf.open_metadata() as meta:
            title = str(meta.get('dc:title') or '') or title
    except Exception:
        pass
    shown = bool((root.get('/ViewerPreferences') or {}).get('/DisplayDocTitle', False))
    r.add('title', 'Title', 'No title is set in the file' if not title.strip()
          else None if shown else 'The title is set but viewers will show the file name instead', title[:100])

    if marked:
        figures = no_alt = headings = 0
        for role, el in _struct_elements(root):
            if role == 'Figure':
                figures += 1
                if not str(el.get('/Alt') or el.get('/ActualText') or '').strip():
                    no_alt += 1
            elif re.fullmatch(r'H[1-6]?', role):
                headings += 1
        r.add('alt', 'Picture descriptions', f'{no_alt} of {figures} pictures have no description' if no_alt else None,
              f'All {figures} pictures are described' if figures else 'No pictures')
        r.add('headings', 'Headings', None if headings else 'No headings are marked', f'{headings} marked')
    if len(pdf.pages) > 9:
        outlines = root.get('/Outlines')
        r.add('bookmarks', 'Bookmarks', None if outlines is not None and '/First' in outlines else 'A long file without bookmarks is hard to move around in', 'Yes')

    unreadable = 0
    import pymupdf
    with pymupdf.open(stream=data, filetype='pdf') as doc:
        for page in doc:
            if page.get_images() and len(page.get_text().strip()) < 20:
                unreadable += 1
    r.add('text', 'Readable text', f'{unreadable} page{"s are" if unreadable > 1 else " is"} a picture of text' if unreadable else None, 'Yes')
    return r.out()


# ── HTML and EPUB ────────────────────────────────────────

class _Html:
    """Findings over one or more HTML documents."""

    def __init__(self):
        self.images = self.no_alt = self.poor_alt = self.tables = self.no_header = self.links = 0
        self.skips, self.no_lang, self.docs = [], 0, 0

    def read(self, data):
        doc = html.document_fromstring(data)
        self.docs += 1
        top = doc.getroottree().getroot()
        if not (top.get('lang') or top.get('{http://www.w3.org/XML/1998/namespace}lang') or top.get('xml:lang')):
            self.no_lang += 1
        for img in doc.iter('img'):
            self.images += 1
            alt = img.get('alt')
            if alt is None or (not alt.strip() and img.get('role') not in ('presentation', 'none')):
                self.no_alt += 1
            elif alt.strip() and PLACEHOLDER_ALT.search(alt.strip()):
                self.poor_alt += 1
        for table in doc.iter('table'):
            self.tables += 1
            if next(table.iter('th'), None) is None:
                self.no_header += 1
        for a in doc.iter('a'):
            if a.get('href') and GENERIC_LINK.match((a.text_content() or '').strip()):
                self.links += 1
        level = 0
        for h in doc.iter('h1', 'h2', 'h3', 'h4', 'h5', 'h6'):
            n = int(h.tag[1])
            if level and n > level + 1:
                self.skips.append((h.text_content() or '').strip()[:60])
            level = n

    def report(self, r):
        r.add('language', 'Language', 'No language is set, so a screen reader may use the wrong voice' if self.no_lang else None, 'Set')
        problems = []
        if self.no_alt:
            problems.append(f'{self.no_alt} of {self.images} pictures have no description')
        if self.poor_alt:
            problems.append(f'{self.poor_alt} only say "image" or a file name')
        r.add('alt', 'Picture descriptions', '; '.join(problems) or None, f'All {self.images} pictures are described' if self.images else 'No pictures')
        r.add('tables', 'Table headings', f'{self.no_header} of {self.tables} tables have no heading cells' if self.no_header else None, 'All marked' if self.tables else 'No tables')
        r.add('headings', 'Heading order', f'A level is skipped before "{self.skips[0]}"' + (f' and {len(self.skips) - 1} more' if len(self.skips) > 1 else '')
              if self.skips else None, 'In order')
        r.add('links', 'Link wording', f'{self.links} link{"s" if self.links > 1 else ""} only say "here" or similar' if self.links else None, 'Clear')


def check_html(data):
    r, h = Report(), _Html()
    try:
        h.read(data)
    except Exception as e:
        r.add('open', 'File', f'The HTML could not be read: {e}', '')
        return r.out()
    h.report(r)
    return r.out()


def check_epub(data):
    r, h = Report(), _Html()
    try:
        z = zipfile.ZipFile(io.BytesIO(data))
        names = z.namelist()
        if sum(i.file_size for i in z.infolist()) > 500 * 1024 * 1024:
            raise ValueError('too large')
        opf = z.read(next(n for n in names if n.endswith('.opf')))
        # The package and the pages share one language, usually set in the package.
        safe = etree.XMLParser(resolve_entities=False, no_network=True)
        has_lang = any(e.tag.endswith('}language') and (e.text or '').strip() for e in etree.fromstring(opf, safe).iter() if isinstance(e.tag, str))
        for n in names:
            if re.search(r'\.x?html?$', n) and not re.search(r'(^|/)(nav|title_page|cover)\.x?html$', n):
                h.read(z.read(n))
    except Exception as e:
        r.add('open', 'File', f'The EPUB could not be read: {e}', '')
        return r.out()
    if has_lang:
        h.no_lang = 0
    h.report(r)
    r.add('metadata', 'Accessibility details', None if b'schema:accessMode' in opf else 'The file does not say what accessibility features it has', 'Included')
    return r.out()
