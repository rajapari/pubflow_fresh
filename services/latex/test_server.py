"""Contract tests for the LaTeX compile service.

The real compiler isn't available in CI/dev boxes, so subprocess.run is
stubbed to emit a fake PDF. What we verify is the HTTP contract the worker
relies on: key acceptance (source|latex), resource files written next to the
document, archive bundles, and the response shape {pdf, logs, errors, metadata}.

Run: python -m pytest services/latex/test_server.py -q
"""
import base64
import io
import os
import zipfile

import pytest

import server
from server import app


class FakeCompletedProcess:
    def __init__(self):
        self.returncode = 0
        self.stdout = 'This is XeTeX (fake)\nOutput written.'
        self.stderr = ''


def make_zip(files):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, 'w') as z:
        for name, content in files.items():
            z.writestr(name, content)
    return base64.b64encode(buf.getvalue()).decode()


@pytest.fixture()
def client(monkeypatch):
    seen = {'resources': [], 'cmds': [], 'cwd': None}

    def fake_run(cmd, **kwargs):
        cwd = kwargs.get('cwd')
        seen['cmds'].append(cmd)
        seen['cwd'] = cwd
        if cmd[0] == 'bibtex':
            return FakeCompletedProcess()
        stem = os.path.splitext(os.path.basename(cmd[-1]))[0]
        seen['resources'] = sorted(
            f for f in os.listdir(cwd) if not f.startswith(stem + '.')
        )
        with open(os.path.join(cwd, f'{stem}.pdf'), 'wb') as fh:
            fh.write(b'%PDF-1.7 fake\n%%EOF')
        if seen.get('write_bibdata'):
            with open(os.path.join(cwd, f'{stem}.aux'), 'w') as fh:
                fh.write('\\bibdata{refs}\n')
        return FakeCompletedProcess()

    monkeypatch.setattr(server.subprocess, 'run', fake_run)
    app.config['TESTING'] = True
    with app.test_client() as c:
        c.seen = seen
        yield c


def test_source_key_and_response_shape(client):
    res = client.post('/compile', json={
        'source': '\\documentclass{article}\\begin{document}Hi\\end{document}',
        'engine': 'xelatex', 'passes': 2,
    })
    assert res.status_code == 200
    body = res.get_json()
    assert base64.b64decode(body['pdf']).startswith(b'%PDF')
    assert body['errors'] == []
    assert 'Pass 1' in body['logs'] and 'Pass 2' in body['logs']
    assert body['metadata'] == {'engine': 'xelatex', 'passes': 2, 'mainFile': 'doc.tex', 'missingGlyphs': 0}
    assert body['warnings'] == []


def test_legacy_latex_key_still_accepted(client):
    res = client.post('/compile', json={'latex': '\\documentclass{article}x'})
    assert res.status_code == 200
    assert 'pdf' in res.get_json()


def test_resources_written_beside_source_including_subdirectories(client):
    cls = base64.b64encode(b'\\ProvidesClass{myjournal}').decode()
    img = base64.b64encode(b'PNGDATA').decode()
    res = client.post('/compile', json={
        'source': '\\documentclass{myjournal}x',
        'resources': {'myjournal.cls': cls, 'media/image1.png': img},
    })
    assert res.status_code == 200
    assert 'myjournal.cls' in client.seen['resources']
    assert 'media' in client.seen['resources']


def test_resource_path_traversal_rejected(client):
    res = client.post('/compile', json={
        'source': '\\documentclass{article}x',
        'resources': {'../../etc/evil.sty': base64.b64encode(b'bad').decode()},
    })
    assert res.status_code == 400
    assert 'Unsafe' in res.get_json()['error']
    assert client.seen['cmds'] == []


def test_invalid_engine_rejected(client):
    res = client.post('/compile', json={'source': 'x', 'engine': 'pdftex-hax'})
    assert res.status_code == 400


def test_passes_clamped_to_four(client):
    res = client.post('/compile', json={'source': 'x', 'passes': 99})
    assert res.status_code == 200
    assert res.get_json()['metadata']['passes'] == 4
    assert len(client.seen['cmds']) == 4


def test_zip_bundle_compiles_main_file_in_subdirectory(client):
    archive = make_zip({
        'paper/main.tex': '\\documentclass{article}\n\\begin{document}\\input{body}\\end{document}',
        'paper/body.tex': 'Body text with no preamble',
        'paper/figures/fig1.png': 'PNG',
        'README.md': 'notes',
    })
    res = client.post('/compile', json={'archive': archive, 'archiveName': 'bundle.zip'})
    assert res.status_code == 200
    body = res.get_json()
    assert body['metadata']['mainFile'] == 'paper/main.tex'
    assert client.seen['cmds'][0][-1] == 'main.tex'
    assert client.seen['cwd'].replace(os.sep, '/').endswith('paper')
    assert 'figures' in client.seen['resources']


def test_zip_bundle_prefers_main_tex_over_other_candidates(client):
    archive = make_zip({
        'appendix.tex': '\\documentclass{article}\\begin{document}A\\end{document}',
        'main.tex': '\\documentclass{article}\\begin{document}M\\end{document}',
    })
    res = client.post('/compile', json={'archive': archive, 'archiveName': 'x.zip'})
    assert res.status_code == 200
    assert res.get_json()['metadata']['mainFile'] == 'main.tex'


def test_zip_without_a_main_file_is_rejected(client):
    archive = make_zip({'chapter.tex': 'just text', '%comment.tex': '% \\documentclass{article}'})
    res = client.post('/compile', json={'archive': archive, 'archiveName': 'x.zip'})
    assert res.status_code == 400
    assert 'No main .tex' in res.get_json()['error']


def test_zip_slip_rejected(client):
    archive = make_zip({'../escape.tex': '\\documentclass{article}\\begin{document}x\\end{document}'})
    res = client.post('/compile', json={'archive': archive, 'archiveName': 'x.zip'})
    assert res.status_code == 400
    assert client.seen['cmds'] == []


def test_unsupported_archive_type_rejected(client):
    res = client.post('/compile', json={'archive': base64.b64encode(b'Rar!').decode(), 'archiveName': 'x.rar'})
    assert res.status_code == 400
    assert '.rar' in res.get_json()['error']


def test_missing_glyphs_are_reported_not_silently_dropped(client, monkeypatch):
    real_fake = server.subprocess.run

    def run_with_log(cmd, **kwargs):
        result = real_fake(cmd, **kwargs)
        with open(os.path.join(kwargs['cwd'], 'doc.log'), 'w', encoding='utf-8') as fh:
            fh.write('Missing character: There is no ம (U+0BAE) in font [lmroman10-regular]:+tlig;!\n'
                     'Missing character: There is no ம (U+0BAE) in font [lmroman10-regular]:+tlig;!\n'
                     'Missing character: There is no 雨 (U+96E8) in font [lmroman10-regular]:+tlig;!\n')
        return result

    monkeypatch.setattr(server.subprocess, 'run', run_with_log)
    res = client.post('/compile', json={'source': '\\documentclass{article}x', 'passes': 1})
    assert res.status_code == 200
    body = res.get_json()
    assert body['metadata']['missingGlyphs'] == 2
    assert any('U+0BAE' in w for w in body['warnings'])
    assert any('U+96E8' in w for w in body['warnings'])


def test_empty_document_is_a_clear_failure_not_an_empty_pdf(client, monkeypatch):
    def no_pages(cmd, **kwargs):
        stem = os.path.splitext(os.path.basename(cmd[-1]))[0]
        open(os.path.join(kwargs['cwd'], f'{stem}.pdf'), 'wb').close()  # LuaLaTeX's 0-byte leftover
        r = FakeCompletedProcess()
        r.stdout = 'No pages of output.'
        return r

    monkeypatch.setattr(server.subprocess, 'run', no_pages)
    res = client.post('/compile', json={'source': '\\documentclass{article}\\begin{document}\\end{document}', 'passes': 1})
    assert res.status_code == 422
    assert 'produced no pages' in res.get_json()['error']


def test_bibtex_runs_when_aux_cites_a_bib_file(client):
    client.seen['write_bibdata'] = True
    res = client.post('/compile', json={'source': '\\documentclass{article}x', 'passes': 2})
    assert res.status_code == 200
    tools = [c[0] for c in client.seen['cmds']]
    assert tools[1] == 'bibtex'
    # pass 1, bibtex, then two more passes to resolve citations
    assert tools.count('xelatex') == 3
    assert 'BibTeX' in res.get_json()['logs']


def test_health_reports_tool_versions(monkeypatch):
    """The language golden files record these versions (X6)."""
    class Done:
        returncode = 0
        stderr = ''

        def __init__(self, stdout):
            self.stdout = stdout

    def fake_run(cmd, **kwargs):
        if cmd[0] == 'dpkg-query':
            return Done('fonts-noto-core 20201225-2\ntexlive-luatex 2023.20240207-1\n')
        return Done(f'This is {cmd[0]} 1.17.0 (TeX Live 2023)\nmore')

    monkeypatch.setattr(server.subprocess, 'run', fake_run)
    with app.test_client() as c:
        v = c.get('/health').get_json()['versions']
    assert v['lualatex'] == 'This is lualatex 1.17.0 (TeX Live 2023)'
    assert v['packages'] == {'fonts-noto-core': '20201225-2', 'texlive-luatex': '2023.20240207-1'}


def test_health_survives_missing_tools(monkeypatch):
    def missing(cmd, **kwargs):
        raise FileNotFoundError(cmd[0])

    monkeypatch.setattr(server.subprocess, 'run', missing)
    with app.test_client() as c:
        body = c.get('/health').get_json()
    assert body['status'] == 'ok'
    assert body['versions'] == {'lualatex': None, 'xelatex': None, 'packages': {}}
