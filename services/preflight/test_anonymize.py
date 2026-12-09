"""Tests for the double-blind anonymizer (anonymize.py + POST /anonymize).

Synthetic documents built in-test; no sample files needed.
Run: python -m pytest services/preflight/test_anonymize.py -q
"""
import base64
import io
import zipfile

import pymupdf
import pytest

from anonymize import anonymize, name_variants
from server import app

PEOPLE = [
    {'given': 'Jane', 'family': 'Doe', 'email': 'jane.doe@uni.example', 'orcid': '0000-0002-1825-0097',
     'affiliation': 'Example University'},
    {'name': 'Ana María López', 'email': 'alopez@lab.example', 'affiliation': 'Instituto Ejemplo'},
]

W_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'


def make_docx(paragraphs, creator='Jane Doe'):
    """paragraphs: list of lists of run texts (a name may be split across runs)."""
    body = ''.join(
        '<w:p>' + ''.join('<w:r><w:t xml:space="preserve">%s</w:t></w:r>' % r for r in runs) + '</w:p>'
        for runs in paragraphs
    )
    doc = ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
           '<w:document xmlns:w="%s"><w:body>%s'
           '<w:p><w:ins w:id="1" w:author="Jane Doe" w:date="2026-01-01T00:00:00Z"><w:r><w:t>added</w:t></w:r></w:ins></w:p>'
           '</w:body></w:document>' % (W_NS, body))
    core = ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" '
            'xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Rainwater study</dc:title>'
            '<dc:creator>%s</dc:creator><cp:lastModifiedBy>%s</cp:lastModifiedBy></cp:coreProperties>' % (creator, creator))
    rels = ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            '<Relationship Id="rId9" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" '
            'Target="mailto:jane.doe@uni.example" TargetMode="External"/></Relationships>')
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, 'w', zipfile.ZIP_DEFLATED) as z:
        z.writestr('[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>')
        z.writestr('word/document.xml', doc)
        z.writestr('word/_rels/document.xml.rels', rels)
        z.writestr('docProps/core.xml', core)
    return buf.getvalue()


def read(zip_bytes, name):
    return zipfile.ZipFile(io.BytesIO(zip_bytes)).read(name).decode('utf-8')


def test_name_variants_cover_citation_forms():
    v = name_variants('Jane Alice', 'Doe')
    for form in ('Jane Alice Doe', 'Doe, Jane Alice', 'J. A. Doe', 'J.A. Doe', 'J. Doe', 'Doe, J. A.', 'Doe JA', 'Jane Doe'):
        assert form in v


def test_docx_text_names_split_across_runs_metadata_and_tracked_changes():
    data = make_docx([
        ['Title page'],
        ['By Ja', 'ne Doe and A. M. López'],          # split mid-name across runs
        ['Contact: jane.doe@uni.example, ORCID 0000-0002-1825-0097'],
        ['Example University, Department of Water'],
        ['As shown by Doe (2020), yields improve.'],   # bare surname: reported, kept
        ['Doe J, Smith B. Earlier paper. 2019.'],
    ])
    status, out, report = anonymize(data, 'docx', PEOPLE)
    assert status == 'done'
    doc = read(out, 'word/document.xml')
    for leaked in ('Jane Doe', 'Ja</w:t>', 'López', 'jane.doe@uni.example', '0000-0002-1825-0097',
                   'Example University', 'Doe J,', 'w:author="Jane Doe"'):
        assert leaked not in doc, leaked
    assert '[Author]' in doc and '[Email]' in doc and '[ORCID]' in doc and '[Affiliation]' in doc
    assert 'Smith B' in doc                       # other people untouched
    assert 'w:author="Anonymous"' in doc
    core = read(out, 'docProps/core.xml')
    assert 'Jane Doe' not in core and 'Rainwater study' in core
    assert 'jane.doe' not in read(out, 'word/_rels/document.xml.rels')
    assert report['replaced']['name'] >= 3
    assert report['residual'] and report['residual'][0]['term'] == 'Doe'
    assert 'Doe (2020)' in report['residual'][0]['examples'][0]


def test_latex_identity_commands_blanked():
    tex = (r'\documentclass{article}\author[1]{Jane Doe\thanks{Funded}}\affiliation{Example University}'
           r'\email{jane.doe@uni.example}\begin{document}Hello from J. Doe.\end{document}').encode()
    status, out, _ = anonymize(tex, 'latex', PEOPLE)
    text = out.decode()
    assert status == 'done'
    assert r'\author{Anonymous}' in text and r'\affiliation{}' in text and r'\email{}' in text
    assert 'Jane' not in text and 'J. Doe' not in text and 'Example University' not in text


def test_pdf_text_is_removed_not_just_covered():
    doc = pymupdf.open()
    page = doc.new_page()
    page.insert_text((72, 72), 'Rainwater harvesting by Jane Doe')
    page.insert_text((72, 100), 'Example University, jane.doe@uni.example')
    page.insert_text((72, 128), 'Doe Journal of Water is cited here.')
    doc.set_metadata({'author': 'Jane Doe', 'title': 'Rainwater'})
    status, out, report = anonymize(doc.tobytes(), 'pdf', PEOPLE)
    assert status == 'done'
    result = pymupdf.open(stream=out, filetype='pdf')
    text = result[0].get_text()
    assert 'Jane' not in text and 'jane.doe' not in text and 'Example University' not in text
    assert 'Rainwater harvesting by' in text
    assert 'Journal of Water' in text            # "Doe J" must not eat "Doe Journal"
    assert not result.metadata.get('author')


def test_odt_text_and_metadata():
    content = ('<?xml version="1.0" encoding="UTF-8"?>'
               '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" '
               'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:text>'
               '<text:p>By <text:span>Jane</text:span> Doe, Example University</text:p>'
               '</office:text></office:body></office:document-content>')
    meta = ('<?xml version="1.0" encoding="UTF-8"?><office:document-meta '
            'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" '
            'xmlns:meta="urn:oasis:names:tc:opendocument:xmlns:meta:1.0" xmlns:dc="http://purl.org/dc/elements/1.1/">'
            '<office:meta><meta:initial-creator>Jane Doe</meta:initial-creator><dc:creator>Jane Doe</dc:creator>'
            '</office:meta></office:document-meta>')
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, 'w') as z:
        z.writestr(zipfile.ZipInfo('mimetype'), 'application/vnd.oasis.opendocument.text')
        z.writestr('content.xml', content)
        z.writestr('meta.xml', meta)
    status, out, _ = anonymize(buf.getvalue(), 'odt', PEOPLE)
    assert status == 'done'
    assert 'Jane' not in read(out, 'content.xml') and 'Example University' not in read(out, 'content.xml')
    assert 'Jane' not in read(out, 'meta.xml')
    assert zipfile.ZipFile(io.BytesIO(out)).namelist()[0] == 'mimetype'


def test_zip_bundle_processes_members():
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, 'w') as z:
        z.writestr('paper/main.tex', r'\author{Jane Doe}Text by Jane Doe.')
        z.writestr('paper/doe-figure1.png', b'\x89PNG\r\n\x1a\n')
    status, out, report = anonymize(buf.getvalue(), 'zip', PEOPLE)
    assert status == 'done'
    assert 'Jane' not in read(out, 'paper/main.tex')
    assert any('doe-figure1.png' in n for n in report['notes'])


def test_rtf_info_group_removed():
    rtf = rb'{\rtf1{\info{\author Jane Doe}{\company Example University}}Written by Jane Doe.}'
    status, out, _ = anonymize(rtf, 'rtf', PEOPLE)
    assert status == 'done' and b'Jane' not in out and b'Example University' not in out


@pytest.mark.parametrize('data,reason', [
    (bytes.fromhex('d0cf11e0a1b11ae1') + b'\0' * 64, '.doc'),
    (bytes.fromhex('377abcaf271c') + b'\0' * 64, '7-Zip'),
])
def test_unsupported_formats_are_reported(data, reason):
    status, out, report = anonymize(data, 'docx' if reason == '.doc' else 'zip', PEOPLE)
    assert status == 'unsupported' and out is None and reason in report['reason']


def test_endpoint_round_trip_and_damaged_file():
    client = app.test_client()
    res = client.post('/anonymize', json={
        'file': base64.b64encode(make_docx([['By Jane Doe']])).decode(), 'kind': 'docx', 'people': PEOPLE,
    })
    body = res.get_json()
    assert res.status_code == 200 and body['status'] == 'done'
    assert 'Jane Doe' not in read(base64.b64decode(body['file']), 'word/document.xml')

    res = client.post('/anonymize', json={'file': base64.b64encode(b'PK\x03\x04broken').decode(), 'kind': 'docx'})
    assert res.status_code == 200 and res.get_json()['status'] == 'error'


def test_title_page_affiliation_markers_and_vancouver_first_initial():
    """Found on the real sample manuscripts: superscript markers right after
    a name ("Jane Doe¹") stopped it matching at all."""
    from anonymize import Redactor
    r = Redactor([{'given': 'A. Test', 'family': 'Author'}, {'name': 'Jane Alice Doe'}])
    out = r.sub('By A. Test Author¹*, Jane Alice Doe². Cited: Doe J, Writer B. Authors: ok')
    assert 'Test Author' not in out and 'Jane Alice Doe' not in out and 'Doe J,' not in out
    assert 'Writer B' in out and 'Authors: ok' in out
