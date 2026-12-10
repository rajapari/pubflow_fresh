"""Tests for the Pandoc conversion service's production-settings support:
JATS tag set, licence/copyright metadata, EPUB cover and accessibility
metadata. Tests that need the pandoc binary are skipped without it (run them
in the container: docker compose exec pandoc python -m pytest -q).

Run: python -m pytest services/pandoc/test_server.py -q
"""
import base64
import io
import shutil
import zipfile

import pytest

from server import A11Y_META, add_epub_accessibility, app

needs_pandoc = pytest.mark.skipif(shutil.which('pandoc') is None, reason='pandoc not installed')
MD = b'# Results\n\nSome text.\n'


@pytest.fixture()
def client():
    app.config['TESTING'] = True
    with app.test_client() as c:
        yield c


def convert(client, **body):
    body = {'inputFormat': 'markdown', 'content': base64.b64encode(MD).decode(), **body}
    return client.post('/convert', json=body)


def tiny_epub(opf='<package><metadata><dc:title>T</dc:title></metadata></package>'):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, 'w') as z:
        z.writestr('mimetype', 'application/epub+zip', compress_type=zipfile.ZIP_STORED)
        z.writestr('EPUB/content.opf', opf, compress_type=zipfile.ZIP_DEFLATED)
    return buf.getvalue()


def test_accessibility_metadata_is_added_once_and_mimetype_stays_first_and_stored():
    out = add_epub_accessibility(tiny_epub())
    z = zipfile.ZipFile(io.BytesIO(out))
    first = z.infolist()[0]
    assert first.filename == 'mimetype' and first.compress_type == zipfile.ZIP_STORED
    opf = z.read('EPUB/content.opf').decode()
    for prop, _ in A11Y_META:
        assert f'property="{prop}"' in opf
    assert opf.index('schema:accessMode') < opf.index('</metadata>')
    assert add_epub_accessibility(out) == out  # idempotent


def test_rejects_unknown_jats_flavour_and_cover_type(client):
    assert convert(client, outputFormat='jats', jatsFlavour='green').status_code == 400
    bad_cover = {'ext': '.svg', 'content': base64.b64encode(b'<svg/>').decode()}
    assert convert(client, outputFormat='epub', epubCover=bad_cover).status_code == 400
    assert convert(client, outputFormat='jats', metadata=['not', 'a', 'map']).status_code == 400


@needs_pandoc
@pytest.mark.parametrize('flavour,dtd', [
    ('archiving', 'Journal Archiving and Interchange DTD'),
    ('publishing', 'Journal Publishing DTD'),
    ('articleauthoring', 'Article Authoring DTD'),
])
def test_jats_tag_set(client, flavour, dtd):
    res = convert(client, outputFormat='jats', jatsFlavour=flavour)
    assert res.status_code == 200, res.get_json()
    assert dtd in base64.b64decode(res.get_json()['content']).decode()


@needs_pandoc
def test_jats_licence_and_copyright(client):
    meta = {
        'copyright': {'statement': '© 2026 The Authors', 'year': '2026', 'holder': 'The Authors'},
        'license': {'type': 'open-access', 'link': 'https://creativecommons.org/licenses/by/4.0/', 'text': 'CC BY 4.0'},
    }
    xml = base64.b64decode(convert(client, outputFormat='jats', metadata=meta).get_json()['content']).decode()
    assert '<permissions>' in xml and 'creativecommons.org/licenses/by/4.0/' in xml
    assert 'The Authors' in xml


@needs_pandoc
def test_epub_cover_and_accessibility(client):
    png = base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==')
    res = convert(client, outputFormat='epub', epubAccessibility=True, extractMedia=True,
                  epubCover={'ext': '.png', 'content': base64.b64encode(png).decode()})
    assert res.status_code == 200, res.get_json()
    z = zipfile.ZipFile(io.BytesIO(base64.b64decode(res.get_json()['content'])))
    opf = z.read(next(n for n in z.namelist() if n.endswith('.opf'))).decode()
    assert 'schema:accessibilitySummary' in opf
    assert 'cover-image' in opf
    assert res.get_json()['media'] == {}  # the cover/metadata temp files aren't returned as media


REF = {'id': 'r1', 'type': 'article-journal', 'title': 'Notes on <i>E. coli</i>',
       'author': [{'family': 'Smith', 'given': 'Anna B.'}, {'family': 'Jones', 'given': 'C.'}],
       'container-title': 'Journal of Tests', 'volume': '3', 'page': '1-9', 'issued': {'date-parts': [[2001]]}}


def test_unknown_reference_style(client):
    for style in ('nope', '../server', ''):
        assert client.post('/references', json={'style': style, 'items': [REF]}).status_code == 400
    assert client.post('/references', json={'style': 'apa', 'items': []}).status_code == 400


@needs_pandoc
@pytest.mark.parametrize('style,start,numbered', [
    ('apa', 'Smith, A. B., & Jones, C. (2001).', False),
    ('vancouver', 'Smith AB, Jones C.', True),
    ('american-medical-association', 'Smith AB, Jones C.', True),
    ('ieee', 'A. B. Smith and C. Jones,', True),
    ('nature', 'Smith, A. B. & Jones, C.', True),
    ('council-of-science-editors', 'Smith AB, Jones C. 2001.', False),
    ('harvard-cite-them-right', 'Smith, A.B. and Jones, C. (2001)', False),
    ('modern-language-association', 'Smith, Anna B., and C. Jones.', False),
    ('chicago-author-date', 'Smith, Anna B., and C. Jones. 2001.', False),
    ('chicago-note-bibliography', 'Smith, Anna B., and C. Jones.', False),
])
def test_reference_styles(client, style, start, numbered):
    res = client.post('/references', json={'style': style, 'items': [REF]})
    assert res.status_code == 200, res.get_json()
    entry = res.get_json()['entries'][0]
    text = ''.join(r['text'] for r in entry['runs'])
    assert text.startswith(start), text
    assert 'Journal of Tests' in text
    assert entry['numbered'] is numbered and entry['id'] == 'r1'
