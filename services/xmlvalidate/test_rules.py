"""Journal-specific validation rules (production settings): JATS tag set,
licence in the XML, EPUB accessibility metadata, warnings that block.

Run: python -m pytest services/xmlvalidate/test_rules.py -q
"""
import base64
import io
import zipfile

import pytest

from server import app

BODY = b'''<article xmlns:xlink="http://www.w3.org/1999/xlink" dtd-version="1.2">
  <front><journal-meta><journal-id>jt</journal-id></journal-meta>
    <article-meta>
      <title-group><article-title>A Complete Test Article</article-title></title-group>
      <contrib-group><contrib><name><surname>Doe</surname></name></contrib></contrib-group>
      <abstract><p>An abstract of sufficient substance.</p></abstract>
      %s
    </article-meta>
  </front>
  <body><p>Body text.</p></body>
</article>'''
LICENSE = b'<permissions><license xlink:href="https://creativecommons.org/licenses/by/4.0/"><license-p>CC BY</license-p></license></permissions>'


def jats(doctype=None, licence=False):
    head = b'<?xml version="1.0" encoding="UTF-8"?>\n'
    if doctype:
        head += b'<!DOCTYPE article PUBLIC "-//NLM//DTD JATS (Z39.96) ' + doctype + b' v1.2 20190208//EN" "x.dtd">\n'
    return head + BODY % (LICENSE if licence else b'')


A11Y = ''.join(f'<meta property="{p}">x</meta>' for p in (
    'schema:accessMode', 'schema:accessModeSufficient', 'schema:accessibilityFeature',
    'schema:accessibilityHazard', 'schema:accessibilitySummary'))


def epub(accessible):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, 'w') as z:
        z.writestr('mimetype', 'application/epub+zip', compress_type=zipfile.ZIP_STORED)
        z.writestr('META-INF/container.xml', '<container><rootfiles><rootfile full-path="EPUB/content.opf"/></rootfiles></container>')
        z.writestr('EPUB/content.opf', f'<package><metadata>{A11Y if accessible else ""}</metadata></package>')
    return buf.getvalue()


@pytest.fixture()
def client():
    app.config['TESTING'] = True
    with app.test_client() as c:
        yield c


def post(client, kind, raw, rules=None):
    body = {'kind': kind, 'content': base64.b64encode(raw).decode()}
    if rules is not None:
        body['rules'] = rules
    return client.post('/validate', json=body).get_json()


def codes(res):
    return {c['code'] for c in res['checks']}


def test_no_rules_keeps_old_behaviour(client):
    res = post(client, 'jats', jats())
    assert not codes(res) & {'wrong-tag-set', 'missing-license', 'warnings-block', 'no-doctype'}


def test_tag_set(client):
    ok = post(client, 'jats', jats(b'Journal Publishing DTD'), {'jatsFlavour': 'publishing'})
    assert 'tag-set' in codes(ok)
    wrong = post(client, 'jats', jats(b'Journal Archiving and Interchange DTD'), {'jatsFlavour': 'publishing'})
    assert 'wrong-tag-set' in codes(wrong) and wrong['status'] == 'fail'
    assert 'no-doctype' in codes(post(client, 'jats', jats(), {'jatsFlavour': 'archiving'}))


def test_licence_required(client):
    missing = post(client, 'jats', jats(), {'requireLicense': True})
    assert 'missing-license' in codes(missing) and missing['status'] == 'fail'
    assert 'has-license' in codes(post(client, 'jats', jats(licence=True), {'requireLicense': True}))


def test_warnings_block(client):
    res = post(client, 'jats', jats(), {'jatsFlavour': 'archiving', 'warningsBlock': True})
    assert 'warnings-block' in codes(res) and res['status'] == 'fail'


def test_epub_accessibility(client):
    rules = {'requireAccessibility': True}
    missing = post(client, 'epub', epub(False), rules)
    assert 'missing-accessibility-metadata' in codes(missing) and missing['status'] == 'fail'
    assert 'accessibility-metadata' in codes(post(client, 'epub', epub(True), rules))
