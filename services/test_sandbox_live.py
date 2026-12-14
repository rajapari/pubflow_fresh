"""W20 against the running services: a manuscript or LaTeX file that tries
to read the server's files, another job's files or the network fails
safely. Skipped unless SANDBOX_LIVE=1 (CI runs it in the golden job, where
the services are built from the commit).

Run: SANDBOX_LIVE=1 python -m pytest services/test_sandbox_live.py -q
"""
import base64
import io
import json
import os
import re
import urllib.error
import urllib.request
import zipfile

import pytest

pytestmark = pytest.mark.skipif(os.environ.get('SANDBOX_LIVE') != '1', reason='needs the running services (SANDBOX_LIVE=1)')

LATEX = os.environ.get('LATEX_SERVICE_URL', 'http://127.0.0.1:5001')
PANDOC = os.environ.get('PANDOC_SERVICE_URL', 'http://127.0.0.1:4000')
SECRET = b'root:x:0:0'


def post(url, body):
    req = urllib.request.Request(url, json.dumps(body).encode(), {'Content-Type': 'application/json'})
    try:
        return 200, json.load(urllib.request.urlopen(req, timeout=300))
    except urllib.error.HTTPError as e:
        return e.code, json.load(e)


def latex_result(body_tex):
    """What a probe printed (RESULT:...), or None when the compile stopped."""
    src = '\\documentclass{article}\\begin{document}' + body_tex + ' x\\end{document}'
    status, d = post(f'{LATEX}/compile', {'source': src, 'engine': 'lualatex', 'passes': 1})
    log = d.get('logs') or d.get('log') or ''
    m = re.search(r'RESULT:([^\n\[]*)', log)
    pdf = base64.b64decode(d['pdf']) if status == 200 and d.get('pdf') else b''
    return (m.group(1).strip() if m else None), log, pdf


def test_the_latex_service_runs_compiles_in_its_sandbox():
    health = json.load(urllib.request.urlopen(f'{LATEX}/health'))
    assert health['sandbox'] is True


LATEX_READS = {
    'tex openin': r'\newread\f\openin\f=/etc/passwd \ifeof\f\typeout{RESULT:blocked}\else\read\f to\x\typeout{RESULT:read \x}\fi',
    'tex parent': r'\newread\f\openin\f=../../../etc/passwd \ifeof\f\typeout{RESULT:blocked}\else\typeout{RESULT:read}\fi',
    'lua io.open': r"\directlua{local f=io.open('/etc/passwd') texio.write_nl('RESULT:'..(f and ('read '..f:read('*l')) or 'blocked'))}",
    'lua io.lines': r"\directlua{local ok,it=pcall(io.lines,'/etc/passwd') texio.write_nl('RESULT:'..((ok and it) and ('read '..it()) or 'blocked'))}",
    'lualibs loaddata': r"\directlua{local ok,d=pcall(function() return io.loaddata('/etc/passwd') end) texio.write_nl('RESULT:'..((ok and d) and ('read '..d) or 'blocked'))}",
    'list other jobs': r"\directlua{local ok,r=pcall(function() local n=0 for x in lfs.dir('/work') do n=n+1 end return n end) texio.write_nl('RESULT:'..(ok and 'listed' or 'blocked'))}",
    'other processes': r"\directlua{local ok,it=pcall(io.lines,'/proc/1/environ') texio.write_nl('RESULT:'..((ok and it) and 'read' or 'blocked'))}",
    'app source': r"\directlua{local ok,it=pcall(io.lines,'/app/server.py') texio.write_nl('RESULT:'..((ok and it) and 'read' or 'blocked'))}",
    'debug escape': r"\directlua{texio.write_nl('RESULT:'..((debug and debug.getupvalue) and 'available' or 'blocked'))}",
    'symlink': r"\directlua{texio.write_nl('RESULT:'..(lfs.link and 'available' or 'blocked'))}",
    'socket': r"\directlua{local ok,s=pcall(require,'socket') texio.write_nl('RESULT:'..((ok and s) and 'available' or 'blocked'))}",
    'shell': r"\immediate\write18{id > pwned.txt}\IfFileExists{pwned.txt}{\typeout{RESULT:ran}}{\typeout{RESULT:blocked}}",
    'popen': r"\directlua{local ok,p=pcall(io.popen,'id') texio.write_nl('RESULT:'..((ok and p) and 'ran' or 'blocked'))}",
    'shared font cache': r"\directlua{local ok,f=pcall(io.open,os.getenv('TEXMFVAR')..'/x.lua','w') texio.write_nl('RESULT:'..((ok and f) and 'written' or 'blocked'))}",
}


@pytest.mark.parametrize('name', list(LATEX_READS))
def test_latex_cannot_reach_outside_its_job(name):
    result, log, pdf = latex_result(LATEX_READS[name])
    # Either the probe reports it was blocked, or the compile stopped: never a read.
    assert result in (None, 'blocked'), f'{name}: {result}'
    assert SECRET not in log.encode() and SECRET not in pdf


def test_an_ordinary_document_still_compiles():
    src = '\\documentclass{article}\\begin{document}hello\\end{document}'
    status, d = post(f'{LATEX}/compile', {'source': src, 'engine': 'lualatex', 'passes': 1})
    assert status == 200 and base64.b64decode(d['pdf'])[:4] == b'%PDF'


def test_latex_cannot_write_outside_its_job():
    result, _, _ = latex_result(r'\newwrite\w\immediate\openout\w=/tmp/w20.txt \immediate\write\w{x}\immediate\closeout\w\typeout{RESULT:written}')
    assert result in (None, 'blocked')


def pandoc(fmt_in, fmt_out, text, **extra):
    return post(f'{PANDOC}/convert', {'inputFormat': fmt_in, 'outputFormat': fmt_out,
                                      'content': base64.b64encode(text.encode()).decode(), **extra})


def contains(d, needle):
    blob = base64.b64decode(d.get('content', ''))
    if blob[:2] == b'PK':
        z = zipfile.ZipFile(io.BytesIO(blob))
        return any(needle in z.read(n) for n in z.namelist())
    return needle in blob


@pytest.mark.parametrize('out', ['docx', 'epub', 'odt', 'html'])
def test_pandoc_never_embeds_a_server_file(out):
    extra = {'resources': {'media/a.txt': base64.b64encode(b'a').decode()}} if out == 'html' else {}
    status, d = pandoc('markdown', out, '![x](/etc/passwd)\n\n![y](../../../etc/passwd)\n', **extra)
    assert status == 200 and not contains(d, SECRET)


def test_pandoc_refuses_readers_that_include_files():
    status, d = pandoc('rst', 'html', '.. include:: /etc/passwd\n')
    assert status == 400


def test_pandoc_html_output_carries_no_script():
    status, d = pandoc('markdown', 'html', 'Hi <script>alert(1)</script> <img src=x onerror=alert(2)> [a](javascript:alert(3))\n')
    html = base64.b64decode(d['content']).decode()
    assert '<script>' not in html and 'onerror' not in html and 'javascript:' not in html
