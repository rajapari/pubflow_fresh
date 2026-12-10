import base64
import io
import shutil

import pymupdf as fitz
import pytest
from PIL import Image

from server import app
from vector import Unreadable, check

needs_gs = pytest.mark.skipif(shutil.which('gs') is None, reason='Ghostscript not installed')
needs_rsvg = pytest.mark.skipif(shutil.which('rsvg-convert') is None, reason='librsvg not installed')

EPS = b'''%!PS-Adobe-3.0 EPSF-3.0
%%BoundingBox: 0 0 200 100
1 0 0 setrgbcolor 10 10 100 50 rectfill
0 setgray 0.1 setlinewidth 0 0 moveto 200 100 lineto stroke
showpage
%%EOF
'''
SVG = b'<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><rect width="50" height="50" fill="red"/>%s</svg>'


def pdf(draw, pages=1):
    doc = fitz.open()
    for _ in range(pages):
        draw(doc.new_page(width=200, height=100))
    return doc.tobytes()


def lines(page):
    page.draw_line((0, 0), (100, 50), color=(1, 0, 0), width=1)


def picture(page):
    buf = io.BytesIO()
    Image.new('RGB', (100, 50), 'red').save(buf, 'PNG')
    page.insert_image(page.rect, stream=buf.getvalue())


def test_clean_pdf():
    r = check(pdf(lines), 'pdf', 300)
    assert r['issues'] == [] and r['colorMode'] == 'RGB' and r['widthMm'] == 71
    assert Image.open(io.BytesIO(r['preview'])).format == 'PNG'


def test_several_pages_and_thin_lines():
    def thin(page):
        lines(page)
        page.draw_line((0, 9), (9, 9), width=0.1)
    issues = ' '.join(check(pdf(thin, 2), 'pdf', 300)['issues'])
    assert '2 pages' in issues and 'thinner than' in issues


def test_picture_pretending_to_be_a_drawing():
    issues = ' '.join(check(pdf(picture), 'pdf', 300)['issues'])
    assert 'picture saved as a drawing' in issues and '36 dpi' in issues


def test_unreadable():
    for data in (b'not a pdf', pdf(lambda p: None)):
        with pytest.raises(Unreadable):
            check(data, 'pdf', 300)


@needs_gs
def test_eps():
    r = check(EPS, 'eps', 300)
    assert r['pdf'].startswith(b'%PDF') and r['colorMode'] == 'RGB'
    assert any('thinner' in i for i in r['issues'])
    with pytest.raises(Unreadable):
        check(b'%!PS-Adobe-3.0 EPSF-3.0\nthis is nonsense\n', 'eps', 300)


@needs_gs
def test_eps_cannot_read_files():
    with pytest.raises(Unreadable):
        check(EPS.replace(b'showpage', b'(/etc/passwd) (r) file pop showpage'), 'eps', 300)


@needs_rsvg
def test_svg():
    assert check(SVG % b'', 'svg', 300)['issues'] == []
    issues = check(SVG % b'<text x="9" y="9" font-family="Arial">Hi</text><image href="http://x/y.png"/>', 'svg', 300)['issues']
    assert any('Arial' in i for i in issues) and any('outside the file' in i for i in issues)


def test_route():
    client = app.test_client()
    ok = client.post('/vector', json={'file': base64.b64encode(pdf(lines)).decode(), 'kind': 'pdf'})
    assert ok.status_code == 200 and base64.b64decode(ok.json['preview']).startswith(b'\x89PNG')
    assert client.post('/vector', json={'file': base64.b64encode(b'junk').decode(), 'kind': 'pdf'}).status_code == 400
