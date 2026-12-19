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


def test_rejects_a_bad_language_tag(client):
    assert convert(client, outputFormat='epub', language='en; rm -rf').status_code == 400


@needs_pandoc
@pytest.mark.parametrize('language,expected', [(None, 'en'), ('ta', 'ta')])
def test_epub_language_is_never_the_server_locale(client, language, expected):
    # Pandoc used to write the container's locale ("C") into dc:language.
    body = {'outputFormat': 'epub'}
    if language:
        body['language'] = language
    res = convert(client, **body)
    assert res.status_code == 200, res.get_json()
    z = zipfile.ZipFile(io.BytesIO(base64.b64decode(res.get_json()['content'])))
    opf = z.read(next(n for n in z.namelist() if n.endswith('.opf'))).decode()
    assert f'<dc:language>{expected}</dc:language>' in opf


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


# ── Content masters (X1) ─────────────────────────────────

PNG = base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==')
B64 = lambda b: base64.b64encode(b).decode()


@needs_pandoc
def test_master_endpoint_builds_jats(client):
    res = client.post('/master', json={'kind': 'jats', 'inputFormat': 'markdown', 'content': B64(b'# One\n\nText.\n'), 'meta': {'title': 'T'}})
    assert res.status_code == 200
    body = res.get_json()
    assert body['root'] == 'article' and '<article-title>T</article-title>' in body['xml']


@needs_pandoc
def test_master_endpoint_reports_a_bad_file_as_the_editors_problem(client):
    res = client.post('/master', json={'kind': 'jats', 'inputFormat': 'xml', 'content': B64(b'<a><c></a>'), 'meta': {}})
    assert res.status_code == 422
    assert 'not well-formed' in res.get_json()['error']


@needs_pandoc
def test_html_from_a_master_carries_its_images(client):
    xml = b'<article xmlns:xlink="http://www.w3.org/1999/xlink"><front><article-meta><title-group><article-title>T</article-title></title-group></article-meta></front><body><sec><title>S</title><fig><graphic xlink:href="media/f.png"/></fig></sec></body></article>'
    res = client.post('/convert', json={'inputFormat': 'jats', 'outputFormat': 'html', 'content': B64(xml), 'resources': {'media/f.png': B64(PNG)}})
    assert res.status_code == 200
    html = base64.b64decode(res.get_json()['content']).decode()
    assert 'data:image/png;base64' in html
    assert res.get_json()['media'] == {}


def test_resources_cannot_escape_the_work_folder(client):
    res = client.post('/convert', json={'inputFormat': 'jats', 'outputFormat': 'html', 'content': B64(b'<article/>'), 'resources': {'../../etc/x': B64(b'x')}})
    assert res.status_code == 400
    assert 'Unsafe resource path' in res.get_json()['error']


# ── W20: conversions stay inside their own job ──────────

def _outputs_contain(res, needle):
    blob = base64.b64decode(res.get_json()['content'])
    if blob[:2] == b'PK':
        z = zipfile.ZipFile(io.BytesIO(blob))
        return any(needle in z.read(n) for n in z.namelist())
    return needle in blob


@needs_pandoc
@pytest.mark.parametrize('out', ['docx', 'epub', 'odt', 'html'])
def test_an_image_path_outside_the_job_is_never_read(client, out):
    body = {'inputFormat': 'markdown', 'outputFormat': out, 'content': B64(b'![x](/etc/passwd)\n\n![y](../../../etc/hostname)\n')}
    if out == 'html':
        body['resources'] = {'media/f.png': B64(PNG)}  # embeds resources
    res = client.post('/convert', json=body)
    assert res.status_code == 200
    assert not _outputs_contain(res, b'root:x:0:0')
    assert any('left out' in w for w in res.get_json()['warnings'])


@needs_pandoc
def test_a_web_image_is_not_downloaded(client):
    res = client.post('/convert', json={'inputFormat': 'markdown', 'outputFormat': 'docx',
                                        'content': B64(b'![x](http://127.0.0.1:4000/health)\n')})
    assert res.status_code == 200
    assert not _outputs_contain(res, b'"status"')
    assert any('not downloaded' in w for w in res.get_json()['warnings'])


@pytest.mark.parametrize('fmt', ['rst', 'org', 'typst', 'textile'])
def test_input_formats_that_can_include_files_are_refused(client, fmt):
    res = client.post('/convert', json={'inputFormat': fmt, 'outputFormat': 'html', 'content': B64(b'.. include:: /etc/passwd\n')})
    assert res.status_code == 400
    assert 'Unsupported input format' in res.get_json()['error']


@needs_pandoc
def test_latex_input_cannot_pull_in_other_files(client):
    res = client.post('/convert', json={'inputFormat': 'latex', 'outputFormat': 'markdown',
                                        'content': B64(b'\\input{/etc/passwd}\n\\include{../../etc/hostname}\nhello\n')})
    assert res.status_code == 200
    assert not _outputs_contain(res, b'root:x:0:0')


@needs_pandoc
def test_html_output_carries_no_script(client):
    md = (b'Hi <script>alert(1)</script> <img src=x onerror=alert(2)> [a](javascript:alert(3))\n\n'
          b'[b]{onclick="alert(4)"}\n')
    res = client.post('/convert', json={'inputFormat': 'markdown', 'outputFormat': 'html', 'content': B64(md),
                                        'metadata': {'title': '<script>alert(5)</script>'}})
    assert res.status_code == 200
    html = base64.b64decode(res.get_json()['content']).decode()
    assert 'alert(' not in html.replace('&lt;script&gt;alert(5)&lt;/script&gt;', '')
    assert '<script>' not in html and 'onerror' not in html and 'onclick' not in html and 'javascript:' not in html


@needs_pandoc
def test_svg_resources_are_sanitised_before_they_are_embedded(client):
    svg = b'<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4" onload="alert(1)"><script>alert(2)</script><rect width="4" height="4"/></svg>'
    xml = b'<article xmlns:xlink="http://www.w3.org/1999/xlink"><body><sec><title>S</title><fig><graphic xlink:href="media/f.svg"/></fig></sec></body></article>'
    res = client.post('/convert', json={'inputFormat': 'jats', 'outputFormat': 'html', 'content': B64(xml), 'resources': {'media/f.svg': B64(svg)}})
    assert res.status_code == 200
    html = base64.b64decode(res.get_json()['content']).decode()
    assert '<rect' in html or 'image/svg+xml' in html
    assert 'alert' not in html and 'onload' not in html


@needs_pandoc
def test_images_inside_a_word_file_still_come_through(client):
    docx = client.post('/convert', json={'inputFormat': 'jats', 'outputFormat': 'docx', 'resources': {'media/f.png': B64(PNG)},
                                         'content': B64(b'<article xmlns:xlink="http://www.w3.org/1999/xlink"><body><p>x</p><fig><graphic xlink:href="media/f.png"/></fig></body></article>')})
    assert docx.status_code == 200
    res = client.post('/convert', json={'inputFormat': 'docx', 'outputFormat': 'latex', 'content': docx.get_json()['content'], 'extractMedia': True})
    assert res.status_code == 200
    media = res.get_json()['media']
    assert len(media) == 1 and list(media)[0].startswith('media/')
    assert list(media)[0] in base64.b64decode(res.get_json()['content']).decode()
