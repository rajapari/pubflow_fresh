"""Tests for the XML/EPUB validation service.

Run: python -m pytest services/xmlvalidate/test_server.py -q
"""
import base64
import os

import pytest

import server as _server
from server import app

# ── Official DTDs (installed in the image; skipped without them) ─────────────

needs_dtd = pytest.mark.skipif(
    not all(os.path.exists(os.path.join(_server.DTD_DIR, f)) for f, _ in _server.DTD_FILES.values()),
    reason='NLM DTDs not installed (set DTD_DIR)')


@pytest.fixture()
def no_dtd(monkeypatch, tmp_path):
    """As on a machine without the DTDs: structure checks only."""
    monkeypatch.setattr(_server, 'DTD_DIR', str(tmp_path))
    monkeypatch.setattr(_server, '_DTDS', {})



GOOD_JATS = b'''<?xml version="1.0" encoding="UTF-8"?>
<article xmlns:xlink="http://www.w3.org/1999/xlink" dtd-version="1.3">
  <front>
    <journal-meta><journal-id>jt</journal-id></journal-meta>
    <article-meta>
      <title-group><article-title>A Complete Test Article</article-title></title-group>
      <contrib-group><contrib><name><surname>Doe</surname></name></contrib></contrib-group>
      <abstract><p>An abstract of sufficient substance.</p></abstract>
    </article-meta>
  </front>
  <body><p>Body text. <graphic xlink:href="fig1.png"/></p></body>
</article>'''


@pytest.fixture()
def client():
    app.config['TESTING'] = True
    with app.test_client() as c:
        yield c


def validate(client, kind, raw):
    return client.post('/validate', json={
        'kind': kind, 'content': base64.b64encode(raw).decode(),
    })


def test_health(client):
    res = client.get('/health')
    assert res.status_code == 200
    assert res.get_json()['tool'] == 'xmlvalidate'


@needs_dtd
def test_health_lists_installed_dtds(client):
    dtds = client.get('/health').get_json()['dtds']
    assert set(dtds) == {'archiving', 'publishing', 'articleauthoring', 'bits'}
    assert dtds['bits'] == 'BITS 2.1'


def test_health_lists_no_dtds_when_none_installed(client, no_dtd):
    assert client.get('/health').get_json()['dtds'] == {}


@needs_dtd
def test_complete_jats_passes(client):
    res = validate(client, 'jats', GOOD_JATS)
    assert res.status_code == 200
    body = res.get_json()
    assert body['status'] == 'pass'
    codes = [c['code'] for c in body['checks']]
    assert 'well-formed' in codes
    assert 'dtd-version' in codes


def test_malformed_xml_fails(client):
    res = validate(client, 'jats', b'<article><unclosed>')
    assert res.get_json()['status'] == 'fail'
    assert res.get_json()['checks'][0]['code'] == 'not-well-formed'


def test_wrong_root_fails(client):
    res = validate(client, 'jats', b'<html><body>not jats</body></html>')
    body = res.get_json()
    assert body['status'] == 'fail'
    assert any(c['code'] == 'wrong-root' for c in body['checks'])


def test_missing_title_is_error(client):
    raw = b'''<article dtd-version="1.3"><front>
      <journal-meta/><article-meta><contrib-group/><abstract/></article-meta>
    </front><body/></article>'''
    body = validate(client, 'jats', raw).get_json()
    assert body['status'] == 'fail'
    assert any(c['code'] == 'missing-article-title' and c['level'] == 'error'
               for c in body['checks'])


def test_missing_abstract_only_warns(client):
    start, end = GOOD_JATS.index(b'<abstract'), GOOD_JATS.index(b'</abstract>') + len(b'</abstract>')
    raw = GOOD_JATS[:start] + GOOD_JATS[end:]
    body = validate(client, 'jats', raw).get_json()
    assert body['status'] == 'warn'
    assert any(c['code'] == 'missing-abstract' and c['level'] == 'warning'
               for c in body['checks'])


def test_graphic_without_href_warns(client, no_dtd):
    raw = GOOD_JATS.replace(b'<graphic xlink:href="fig1.png"/>', b'<graphic/>')
    body = validate(client, 'jats', raw).get_json()
    assert body['status'] == 'warn'
    assert any(c['code'] == 'graphic-no-href' for c in body['checks'])


def test_epub_without_java_warns_not_fails(client, monkeypatch):
    # Local dev boxes may lack Java — the service must degrade, not error.
    import server
    monkeypatch.setattr(server.shutil, 'which', lambda _: None)
    body = validate(client, 'epub', b'PK\x03\x04fakeepub').get_json()
    assert body['status'] == 'warn'
    assert body['checks'][0]['code'] == 'epubcheck-unavailable'


def test_unknown_kind_rejected(client):
    res = validate(client, 'docx', b'x')
    assert res.status_code == 400


def test_empty_content_rejected(client):
    res = client.post('/validate', json={'kind': 'jats', 'content': ''})
    assert res.status_code == 400


BOOK = b"""<?xml version="1.0"?>
<book dtd-version="2.1"><book-meta><book-title-group><book-title>A Book</book-title></book-title-group>
<contrib-group><contrib contrib-type="author"><name><surname>Lee</surname></name></contrib></contrib-group></book-meta>
<book-body><book-part book-part-type="chapter" id="c1"><book-part-meta><title-group><title>One</title></title-group></book-part-meta>
<body><p>Text<xref ref-type="fn" rid="fn1">1</xref></p></body></book-part></book-body>
<book-back><fn-group><fn id="fn1"><p>Note</p></fn></fn-group></book-back></book>"""


@needs_dtd
def test_bits_book_passes(client):
    res = validate(client, 'bits', BOOK)
    assert res.status_code == 200
    assert res.get_json()['status'] == 'pass'


def test_bits_fragment_without_its_book_fails(client):
    frag = b'<book-part-wrapper dtd-version="2.1"><book-part><book-part-meta><title-group><title>One</title></title-group></book-part-meta><body><p>x</p></body></book-part></book-part-wrapper>'
    body = validate(client, 'bits', frag).get_json()
    assert body['status'] == 'fail'
    assert any(c['code'] == 'missing-book-title' for c in body['checks'])


def test_bits_duplicate_ids_fail(client):
    body = validate(client, 'bits', BOOK.replace(b'id="fn1"', b'id="c1"')).get_json()
    assert body['status'] == 'fail'
    assert any(c['code'] == 'duplicate-id' for c in body['checks'])


def test_without_the_dtds_it_says_so(client, no_dtd):
    body = validate(client, 'jats', GOOD_JATS).get_json()
    assert body['status'] == 'warn'
    assert any(c['code'] == 'dtd-unavailable' for c in body['checks'])


@needs_dtd
def test_valid_jats_passes_the_dtd(client):
    body = validate(client, 'jats', GOOD_JATS).get_json()
    assert body['status'] == 'pass'
    assert any(c['code'] == 'dtd-valid' and 'Archiving' in c['message'] for c in body['checks'])


@needs_dtd
def test_an_element_the_dtd_does_not_allow_fails(client):
    raw = GOOD_JATS.replace(b'<body>', b'<body><made-up>x</made-up>')
    body = validate(client, 'jats', raw).get_json()
    assert body['status'] == 'fail'
    assert any(c['code'] == 'dtd-error' and 'made-up' in c['message'] for c in body['checks'])


@needs_dtd
def test_graphic_without_href_breaks_the_dtd(client):
    raw = GOOD_JATS.replace(b'<graphic xlink:href="fig1.png"/>', b'<graphic/>')
    body = validate(client, 'jats', raw).get_json()
    assert body['status'] == 'fail'
    assert any(c['code'] == 'dtd-error' and 'xlink:href' in c['message'] for c in body['checks'])


@needs_dtd
def test_the_declared_tag_set_picks_the_dtd(client):
    raw = GOOD_JATS.replace(b'<article', b'<!DOCTYPE article PUBLIC "-//NLM//DTD JATS (Z39.96) Journal Publishing DTD with MathML3 v1.3 20210610//EN" "JATS-journalpublishing1-3-mathml3.dtd">\n<article', 1)
    body = validate(client, 'jats', raw).get_json()
    # Checked against Journal Publishing (stricter: this sample is not complete enough for it).
    assert any(c['code'].startswith('dtd-') and 'Journal Publishing' in c['message'] for c in body['checks'])


@needs_dtd
def test_bits_book_is_checked_against_the_bits_dtd(client):
    body = validate(client, 'bits', BOOK).get_json()
    assert any(c['code'] == 'dtd-valid' and 'BITS 2.1' in c['message'] for c in body['checks'])
    bad = validate(client, 'bits', BOOK.replace(b'<book-body>', b'<book-body><p>loose</p>')).get_json()
    assert bad['status'] == 'fail'
    assert any(c['code'] == 'dtd-error' for c in bad['checks'])
