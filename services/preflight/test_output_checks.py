"""Page-layout and accessibility checks (layout.py, accessibility.py)."""
import base64
import io
import zipfile

import pikepdf
import pymupdf

from accessibility import check_epub, check_html, check_pdf
from layout import check_layout
from server import app

W, H, LEFT, RIGHT, TOP, STEP = 400, 600, 60, 340, 60, 14
SENTENCE = 'rice plants in the upland plots grew taller than those in the lowland plots during'


def typeset(pages):
    """pages: lists of (text, options). Full lines are stretched to the margin,
    like justified text; a line with short=True is the end of a paragraph."""
    doc = pymupdf.open()
    for lines in pages:
        page = doc.new_page(width=W, height=H)
        y = TOP
        for text, o in lines:
            y += o.get('gap', 0)
            x = LEFT + o.get('indent', 0)
            size = o.get('size', 10)
            font = 'hebo' if o.get('bold') else 'helv'
            if not o.get('short') and not o.get('bold'):
                # scale the font's spacing: draw word by word out to the right edge
                want = RIGHT + o.get('over', 0)
                words = text.split()
                widths = [pymupdf.get_text_length(w, font, size) for w in words]
                gap = (want - x - sum(widths)) / (len(words) - 1)
                for w, width in zip(words, widths):
                    page.insert_text((x, y), w + ' ', fontname=font, fontsize=size)
                    x += width + gap
            else:
                page.insert_text((x, y), text, fontname=font, fontsize=size)
            y += STEP
    return doc.tobytes()


FULL = (SENTENCE[:60], {})
NEW = (SENTENCE[:55], {'indent': 12})
END = ('the dry season.', {'short': True})
PARA = [NEW, FULL, FULL, FULL, END]


def found(pages):
    return {c['id'] for c in check_layout(typeset(pages))['checks'] if c['status'] == 'warn'}


def test_clean_pages():
    assert found([PARA * 5, PARA * 5]) == set()


def test_stranded_heading():
    assert found([PARA * 5 + [('3. Results', {'bold': True, 'size': 12, 'gap': 6})], PARA * 5]) == {'stranded_headings'}


def test_widow():
    page1 = PARA * 4 + [NEW, FULL, FULL]
    assert found([page1, [END] + PARA * 4]) == {'widows'}


def test_page_numbers_inside_the_page_do_not_hide_a_widow():
    number = lambda n: (str(n), {'short': True, 'indent': 130, 'gap': 30})  # noqa: E731
    page1 = PARA * 4 + [NEW, FULL, FULL, number(1)]
    assert found([page1, [END] + PARA * 4 + [number(2)]]) == {'widows'}


def test_orphan():
    assert found([PARA * 4 + [NEW], [FULL, FULL, END] + PARA * 4]) == {'orphans'}


def test_overrun_and_unresolved():
    assert found([PARA * 3 + [(FULL[0], {'over': 25})] + PARA * 2, PARA * 5]) == {'overrun'}
    assert found([PARA * 4 + [('See Section ?? for details.', {'short': True})], PARA * 4]) == {'unresolved'}


def test_blank_and_short_last_page():
    assert found([PARA * 5, [], PARA * 5]) == {'blank_pages'}
    assert found([PARA * 5, PARA * 5, [END]]) == {'last_page'}


def test_a_picture_only_pdf_says_so():
    doc = pymupdf.open()
    doc.new_page()
    assert check_layout(doc.tobytes())['status'] == 'warn'


def warns(report):
    return {c['id'] for c in report['checks'] if c['status'] == 'warn'}


def test_untagged_pdf():
    assert warns(check_pdf(typeset([PARA]))) == {'tagged', 'language', 'title'}


def test_tagged_pdf():
    pdf = pikepdf.open(io.BytesIO(typeset([PARA])))
    pdf.Root.MarkInfo = pikepdf.Dictionary(Marked=True)
    pdf.Root.Lang = 'en'
    pdf.docinfo['/Title'] = 'A title'
    pdf.Root.ViewerPreferences = pikepdf.Dictionary(DisplayDocTitle=True)
    N = pikepdf.Name
    pdf.Root.StructTreeRoot = pikepdf.Dictionary(Type=N.StructTreeRoot, K=pikepdf.Array([
        pikepdf.Dictionary(S=N('/Section1')), pikepdf.Dictionary(S=N.Figure, Alt='A chart'), pikepdf.Dictionary(S=N.Figure),
    ]), RoleMap=pikepdf.Dictionary({'/Section1': N.H1}))
    buf = io.BytesIO()
    pdf.save(buf)
    report = check_pdf(buf.getvalue())
    assert warns(report) == {'alt'}
    assert '1 of 2' in next(c['detail'] for c in report['checks'] if c['id'] == 'alt')


GOOD = b'<html lang="en"><body><h1>A</h1><h2>B</h2><img src="a.png" alt="Rice yield by year"><table><tr><th>x</th></tr></table><a href="x">Data set</a></body></html>'
BAD = b'<html><body><h1>A</h1><h3>B</h3><img src="a.png"><img src="b.png" alt="image1.png"><table><tr><td>x</td></tr></table><a href="x">here</a></body></html>'


def test_html():
    assert warns(check_html(GOOD)) == set()
    assert warns(check_html(BAD)) == {'language', 'alt', 'tables', 'headings', 'links'}


def epub(page):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, 'w') as z:
        z.writestr('EPUB/content.opf', '<package xmlns:dc="http://purl.org/dc/elements/1.1/"><metadata><dc:language>en</dc:language></metadata></package>')
        z.writestr('EPUB/text/ch1.xhtml', page)
    return buf.getvalue()


def test_epub():
    assert warns(check_epub(epub(GOOD))) == {'metadata'}
    assert 'alt' in warns(check_epub(epub(BAD))) and 'language' not in warns(check_epub(epub(BAD)))
    assert warns(check_epub(b'junk')) == {'open'}


def test_routes():
    client = app.test_client()
    b64 = base64.b64encode(typeset([PARA])).decode()
    assert client.post('/layout', json={'pdf': b64}).json['report']['pages'] == 1
    assert client.post('/accessibility', json={'file': b64, 'kind': 'pdf'}).json['report']['status'] == 'warn'
    assert client.post('/accessibility', json={'file': b64, 'kind': 'zip'}).status_code == 400
    assert client.post('/layout', json={}).status_code == 400
