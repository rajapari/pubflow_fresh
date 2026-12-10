"""Print covers (cover.py)."""
import base64

import pymupdf
import pytest

from cover import MM, make_cover, spine_width
from server import app

ISSUE = {'pages': 200, 'caliperUm': 110, 'trimWidthMm': 170, 'trimHeightMm': 240, 'bleedMm': 3,
         'journal': 'Journal of Rice Studies', 'issueLine': 'Volume 4, Issue 2, 2026', 'issn': '1234-5678'}


def picture(w=2200, h=3000):
    pix = pymupdf.Pixmap(pymupdf.csRGB, pymupdf.IRect(0, 0, w, h))
    pix.clear_with(120)
    return pix.tobytes('png')


def test_spine_width():
    assert spine_width(200, 110) == 11.6
    assert spine_width(199, 110) == 11.6  # an odd page still needs its leaf


def test_sheet_and_boxes():
    pdf, report = make_cover(ISSUE)
    page = pymupdf.open(stream=pdf)[0]
    assert report['widthMm'] == 351.6
    assert page.trimbox.width / MM == pytest.approx(351.6, abs=0.1)
    assert page.bleedbox.width / MM == pytest.approx(357.6, abs=0.1)
    text = ' '.join(page.get_text().split())
    assert 'ISSN 1234-5678' in text and text.count('Journal of Rice Studies') == 2  # front and spine


def test_spine_lettering_stays_on_the_spine():
    page = pymupdf.open(stream=make_cover(ISSUE)[0])[0]
    down = [ln for b in page.get_text('dict')['blocks'] for ln in b.get('lines', []) if abs(ln['dir'][1]) > 0.9]
    assert len(down) == 1 and down[0]['dir'][1] > 0  # reads downwards
    left, right = (13 + 170) * MM, (13 + 181.6) * MM
    x0, y0, x1, y1 = down[0]['bbox']
    assert left < x0 and x1 < right and y0 > 13 * MM and y1 < (13 + 240) * MM


def test_fonts_are_embedded_and_black_only():
    doc = pymupdf.open(stream=make_cover(ISSUE)[0])
    assert all(f[1] != 'n/a' for f in doc.get_page_fonts(0))
    assert b' rg' not in doc[0].read_contents()


def test_picture_fills_the_front_only():
    pdf, report = make_cover(ISSUE, picture())
    page = pymupdf.open(stream=pdf)[0]
    assert not any('dpi' in w for w in report['warnings'])
    pix = page.get_pixmap()
    at = lambda x_mm, y_mm: pix.pixel(int(x_mm * MM), int(y_mm * MM))  # noqa: E731
    assert at(13 + 181.6 + 85, 130) == (120, 120, 120)
    assert at(13 + 85, 130) == (255, 255, 255)
    assert at(357, 2) == (255, 255, 255)  # nothing beyond the bleed


def test_warnings():
    assert any('dpi' in w for w in make_cover(ISSUE, picture(400, 600))[1]['warnings'])
    assert any('could not be read' in w for w in make_cover(ISSUE, b'nonsense')[1]['warnings'])
    thin = make_cover({**ISSUE, 'pages': 16})
    assert any('too thin' in w for w in thin[1]['warnings'])
    assert ' '.join(pymupdf.open(stream=thin[0])[0].get_text().split()).count('Journal of Rice Studies') == 1


def test_route():
    client = app.test_client()
    r = client.post('/cover', json={**ISSUE, 'image': base64.b64encode(picture()).decode()})
    assert r.status_code == 200 and base64.b64decode(r.json['pdf'])[:4] == b'%PDF'
    assert client.post('/cover', json={'pages': 10}).status_code == 400
