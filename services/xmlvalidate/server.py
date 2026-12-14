"""XML/EPUB validation service (Stage 11).

POST /validate {kind: 'jats'|'bits'|'epub', content: <base64>} →
  {status: 'pass'|'warn'|'fail', checks: [{level, code, message}, ...]}

JATS and BITS: well-formedness, the elements every downstream consumer
(PMC, Crossref, portals) requires, then validation against the official NLM
DTDs (JATS 1.3 in the tag set the file declares, BITS 2.1), installed in the
image from NCBI with pinned checksums. Without them (a bare local run) the
file is checked for structure only, with a warning saying so.

EPUB: delegated to epubcheck (Java). When Java/epubcheck are unavailable
(local dev), returns status 'warn' with an explanatory check instead of
failing — CI/production images always bundle it.
"""
import base64
import io
import json
import os
import shutil
import subprocess
import tempfile
import zipfile

from flask import Flask, request, jsonify
from lxml import etree

app = Flask(__name__)
app.config['MAX_CONTENT_LENGTH'] = 200 * 1024 * 1024  # 200MB — EPUBs bundle images

EPUBCHECK_JAR = os.environ.get('EPUBCHECK_JAR', '/opt/epubcheck/epubcheck.jar')

# Never resolve DTDs/external entities from submitted JATS XML.
_XML_PARSER = etree.XMLParser(resolve_entities=False, no_network=True, dtd_validation=False, load_dtd=False)

# The official DTDs, read from the image, never from the document's DOCTYPE.
DTD_DIR = os.environ.get('DTD_DIR', '/opt/dtd')
DTD_FILES = {
    'archiving': ('JATS-Archiving-1-3-MathML3-DTD/JATS-archivearticle1-3-mathml3.dtd', 'JATS 1.3 Archiving and Interchange'),
    'publishing': ('JATS-Publishing-1-3-MathML3-DTD/JATS-journalpublishing1-3-mathml3.dtd', 'JATS 1.3 Journal Publishing'),
    'articleauthoring': ('JATS-Authoring-1-3-MathML3-DTD/JATS-articleauthoring1-3-mathml3.dtd', 'JATS 1.3 Article Authoring'),
    'bits': ('BITS-2-1-DTD/BITS-book2-1.dtd', 'BITS 2.1'),
}
_DTDS = {}
MAX_DTD_ERRORS = 20

FAIL = 'fail'
WARN = 'warn'
PASS = 'pass'


def check(level, code, message):
    return {'level': level, 'code': code, 'message': message}


# ── JATS ─────────────────────────────────────────────────────────────────────

# element → (level-if-missing, human name). Front-matter identifiers matter
# most: without them Crossref/PMC deposits are rejected outright.
JATS_REQUIRED = [
    ('front',                    'error', 'front matter'),
    ('front/journal-meta',       'error', 'journal metadata'),
    ('front/article-meta',       'error', 'article metadata'),
    ('front/article-meta/title-group/article-title', 'error', 'article title'),
    ('front/article-meta/contrib-group', 'warning', 'contributor group (authors)'),
    ('front/article-meta/abstract',      'warning', 'abstract'),
    ('body',                     'warning', 'article body'),
]


def validate_jats(raw: bytes):
    checks = []
    try:
        root = etree.fromstring(raw, parser=_XML_PARSER)
    except etree.XMLSyntaxError as e:
        return FAIL, [check('error', 'not-well-formed', str(e))]

    checks.append(check('info', 'well-formed', 'XML is well-formed'))

    local_root = etree.QName(root).localname
    if local_root != 'article':
        return FAIL, checks + [check(
            'error', 'wrong-root',
            f'Root element is <{local_root}>, JATS requires <article>')]

    dtd_version = root.get('dtd-version')
    if dtd_version:
        checks.append(check('info', 'dtd-version', f'Declares JATS dtd-version {dtd_version}'))
    else:
        checks.append(check('warning', 'no-dtd-version', 'No dtd-version attribute on <article>'))

    has_error = False
    has_warning = not dtd_version
    tag_set = jats_tag_set(root)
    for path, level, label in JATS_REQUIRED:
        # Article Authoring has no journal metadata: an author writes it.
        if tag_set == 'articleauthoring' and path == 'front/journal-meta':
            continue
        # namespace-agnostic search over local names
        steps = '/'.join(f"*[local-name()='{p}']" for p in path.split('/'))
        found = root.xpath(f'./{steps}')
        if found:
            checks.append(check('info', f'has-{path.split("/")[-1]}', f'Found {label}'))
        else:
            checks.append(check(level, f'missing-{path.split("/")[-1]}', f'Missing {label} (<{path}>)'))
            if level == 'error':
                has_error = True
            else:
                has_warning = True

    # every graphic/inline-graphic should carry an @xlink:href
    for g in root.xpath(".//*[local-name()='graphic' or local-name()='inline-graphic']"):
        href = next((v for k, v in g.attrib.items() if k.endswith('href')), None)
        if not href:
            checks.append(check('warning', 'graphic-no-href', 'A <graphic> has no xlink:href'))
            has_warning = True

    extra, failed = dtd_checks(root, tag_set)
    checks += extra
    has_error = has_error or failed
    has_warning = has_warning or any(c['level'] == 'warning' for c in extra)

    status = FAIL if has_error else (WARN if has_warning else PASS)
    return status, checks


def _load_dtd(name):
    if name not in _DTDS:
        path = os.path.join(DTD_DIR, DTD_FILES[name][0])
        _DTDS[name] = etree.DTD(path) if os.path.exists(path) else None
    return _DTDS[name]


def jats_tag_set(root):
    """The JATS tag set a file declares: its DOCTYPE, else Archiving."""
    public_id = (root.getroottree().docinfo.public_id or '').lower()
    if 'publishing' in public_id:
        return 'publishing'
    if 'authoring' in public_id:
        return 'articleauthoring'
    return 'archiving'


def dtd_checks(root, name):
    """Validate against the official DTD. Returns (checks, failed)."""
    label = DTD_FILES[name][1]
    dtd = _load_dtd(name)
    if dtd is None:
        return [check('warning', 'dtd-unavailable', f'The {label} DTD is not installed here, so the file was checked for structure only')], False
    if dtd.validate(root):
        return [check('info', 'dtd-valid', f'Valid against the {label} DTD')], False
    errors = list(dtd.error_log.filter_from_errors())
    checks = [check('error', 'dtd-invalid', f'Not valid against the {label} DTD: {len(errors)} problem{"" if len(errors) == 1 else "s"}')]
    for e in errors[:MAX_DTD_ERRORS]:
        checks.append(check('error', 'dtd-error', f'Line {e.line}: {e.message}'))
    if len(errors) > MAX_DTD_ERRORS:
        checks.append(check('error', 'dtd-error', f'…and {len(errors) - MAX_DTD_ERRORS} more'))
    return checks, True


def _id_checks(root):
    """Ids are unique and every cross-reference finds its target."""
    checks, ids, dup, dangling = [], {}, set(), set()
    for el in root.iter():
        i = el.get('id')
        if i:
            if i in ids:
                dup.add(i)
            ids[i] = True
    for el in root.iter():
        for r in (el.get('rid') or '').split():
            if r not in ids:
                dangling.add(r)
    if dup:
        checks.append(check('error', 'duplicate-id', 'Ids used more than once: ' + ', '.join(sorted(dup)[:10])))
    if dangling:
        checks.append(check('warning', 'dangling-rid', 'Cross-references with no target: ' + ', '.join(sorted(dangling)[:10])))
    return checks


# ── BITS (books, X1) ─────────────────────────────────────────────────────────

def validate_bits(raw: bytes):
    """A BITS book, or a chapter's fragment (<book-part-wrapper>)."""
    try:
        root = etree.fromstring(raw, parser=_XML_PARSER)
    except etree.XMLSyntaxError as e:
        return FAIL, [check('error', 'not-well-formed', str(e))]
    checks = [check('info', 'well-formed', 'XML is well-formed')]
    tag = etree.QName(root).localname
    if tag not in ('book', 'book-part-wrapper'):
        return FAIL, checks + [check('error', 'wrong-root', f'Root element is <{tag}>, BITS requires <book> or <book-part-wrapper>')]

    def has(path):
        steps = '/'.join(f"*[local-name()='{p}']" for p in path.split('/'))
        return bool(root.xpath(f'./{steps}'))

    if tag == 'book':
        required = [
            ('book-meta', 'error', 'book metadata'),
            ('book-meta/book-title-group/book-title', 'error', 'book title'),
            ('book-meta/contrib-group', 'warning', 'authors or editors'),
            ('book-body/book-part', 'error', 'at least one chapter (<book-part>)'),
        ]
    else:
        required = [
            ('book-meta/book-title-group/book-title', 'error', 'the book this part belongs to'),
            ('book-part/book-part-meta/title-group/title', 'error', 'part title'),
            ('book-part/book-part-meta/contrib-group', 'warning', 'the part\'s authors'),
            ('book-part/body', 'warning', 'part body'),
        ]
    if root.get('dtd-version'):
        checks.append(check('info', 'dtd-version', f'Declares BITS dtd-version {root.get("dtd-version")}'))
    else:
        checks.append(check('warning', 'no-dtd-version', f'No dtd-version attribute on <{tag}>'))
    for path, level, label in required:
        if has(path):
            checks.append(check('info', f'has-{path.split("/")[-1]}', f'Found {label}'))
        else:
            checks.append(check(level, f'missing-{path.split("/")[-1]}', f'Missing {label} (<{path}>)'))
    for g in root.xpath(".//*[local-name()='graphic' or local-name()='inline-graphic']"):
        if not next((v for k, v in g.attrib.items() if k.endswith('href')), None):
            checks.append(check('warning', 'graphic-no-href', 'A <graphic> has no xlink:href'))
    checks += _id_checks(root)
    checks += dtd_checks(root, 'bits')[0]
    levels = {c['level'] for c in checks}
    return (FAIL if 'error' in levels else WARN if 'warning' in levels else PASS), checks


# ── EPUB ─────────────────────────────────────────────────────────────────────

def validate_epub(raw: bytes):
    java = shutil.which('java')
    if not java or not os.path.exists(EPUBCHECK_JAR):
        return WARN, [check(
            'warning', 'epubcheck-unavailable',
            'epubcheck (Java) not installed in this environment — EPUB not validated')]

    with tempfile.TemporaryDirectory() as tmp:
        path = os.path.join(tmp, 'book.epub')
        with open(path, 'wb') as fh:
            fh.write(raw)
        out = os.path.join(tmp, 'report.json')
        subprocess.run(
            [java, '-jar', EPUBCHECK_JAR, path, '--json', out, '--quiet'],
            capture_output=True, text=True, timeout=180,
        )
        # epubcheck exits non-zero on findings; the JSON report is authoritative.
        if not os.path.exists(out):
            return FAIL, [check('error', 'epubcheck-crashed', 'epubcheck produced no report')]
        report = json.load(open(out, encoding='utf-8'))

    checks = []
    has_error = has_warning = False
    for m in report.get('messages', []):
        sev = (m.get('severity') or '').upper()
        level = 'error' if sev in ('ERROR', 'FATAL') else ('warning' if sev == 'WARNING' else 'info')
        has_error = has_error or level == 'error'
        has_warning = has_warning or level == 'warning'
        locations = m.get('locations') or []
        where = f" ({locations[0].get('path')})" if locations else ''
        checks.append(check(level, m.get('ID', 'epubcheck'), f"{m.get('message', '')}{where}"))
    if not checks:
        checks.append(check('info', 'epubcheck-clean', 'epubcheck found no issues'))

    status = FAIL if has_error else (WARN if has_warning else PASS)
    return status, checks


# ── Publisher rules (Publisher Setup › XML & EPUB validation) ───────────────

JATS_DOCTYPE = {
    'archiving': 'Journal Archiving and Interchange DTD',
    'publishing': 'Journal Publishing DTD',
    'articleauthoring': 'Article Authoring DTD',
}
JATS_FLAVOUR_LABEL = {
    'archiving': 'Archiving and Interchange', 'publishing': 'Journal Publishing', 'articleauthoring': 'Article Authoring',
}
A11Y_PROPS = ['schema:accessMode', 'schema:accessModeSufficient', 'schema:accessibilityFeature',
              'schema:accessibilityHazard', 'schema:accessibilitySummary']


def jats_rule_checks(raw: bytes, rules):
    checks, failed = [], False
    try:
        root = etree.fromstring(raw, parser=_XML_PARSER)
    except etree.XMLSyntaxError:
        return checks, False  # already reported as not-well-formed
    flavour = rules.get('jatsFlavour')
    if flavour in JATS_DOCTYPE:
        public_id = root.getroottree().docinfo.public_id or ''
        label = JATS_FLAVOUR_LABEL[flavour]
        if not public_id:
            checks.append(check('warning', 'no-doctype', f'No DOCTYPE — can\'t confirm the {label} tag set'))
        elif JATS_DOCTYPE[flavour].lower() not in public_id.lower():
            checks.append(check('error', 'wrong-tag-set', f'Uses "{public_id}"; the journal requires the JATS {label} tag set'))
            failed = True
        else:
            checks.append(check('info', 'tag-set', f'JATS {label} tag set'))
    if rules.get('requireLicense'):
        lic = root.xpath(".//*[local-name()='permissions']/*[local-name()='license']")
        if lic:
            checks.append(check('info', 'has-license', 'Licence present in <permissions>'))
        else:
            checks.append(check('error', 'missing-license', 'No <license> in <permissions> — the journal requires the article licence in the XML'))
            failed = True
    return checks, failed


def epub_rule_checks(raw: bytes, rules):
    checks, failed = [], False
    if not rules.get('requireAccessibility'):
        return checks, failed
    try:
        z = zipfile.ZipFile(io.BytesIO(raw))
        opf_name = next((n for n in z.namelist() if n.endswith('.opf')), None)
        opf = z.read(opf_name).decode('utf-8', 'replace') if opf_name else ''
    except zipfile.BadZipFile:
        return [check('error', 'not-epub', 'Not a valid EPUB (ZIP) file')], True
    missing = [p for p in A11Y_PROPS if f'property="{p}"' not in opf]
    if missing:
        checks.append(check('error', 'missing-accessibility-metadata',
                            'Missing accessibility metadata: ' + ', '.join(m.split(':')[1] for m in missing)))
        failed = True
    else:
        checks.append(check('info', 'accessibility-metadata', 'Accessibility metadata present'))
    return checks, failed


def apply_rules(kind, raw, status, checks, rules):
    if not rules or kind == 'bits':
        return status, checks
    extra, failed = (jats_rule_checks if kind == 'jats' else epub_rule_checks)(raw, rules)
    checks = checks + extra
    if failed:
        status = FAIL
    elif status == PASS and any(c['level'] == 'warning' for c in extra):
        status = WARN
    if status == WARN and rules.get('warningsBlock'):
        checks.append(check('error', 'warnings-block', 'The journal treats validation warnings as errors'))
        status = FAIL
    return status, checks


@app.route('/health')
def health():
    return jsonify({
        'status': 'ok', 'tool': 'xmlvalidate',
        'epubcheck': bool(shutil.which('java') and os.path.exists(EPUBCHECK_JAR)),
        # Which official DTDs this build checks against (see the Dockerfile).
        'dtds': {name: label for name, (path, label) in DTD_FILES.items()
                 if os.path.exists(os.path.join(DTD_DIR, path))},
        'lxml': etree.__version__,
    })


@app.route('/validate', methods=['POST'])
def validate():
    try:
        d = request.get_json(force=True)
        kind = d.get('kind')
        raw = base64.b64decode(d.get('content', ''))
        if not raw:
            return jsonify({'error': 'content is empty'}), 400
        if kind == 'jats':
            status, checks = validate_jats(raw)
        elif kind == 'bits':
            status, checks = validate_bits(raw)
        elif kind == 'epub':
            status, checks = validate_epub(raw)
        else:
            return jsonify({'error': f'unknown kind: {kind}'}), 400
        rules = d.get('rules') if isinstance(d.get('rules'), dict) else None
        status, checks = apply_rules(kind, raw, status, checks, rules)
        return jsonify({'status': status, 'checks': checks})
    except subprocess.TimeoutExpired:
        return jsonify({'error': 'validation timed out'}), 504
    except Exception as e:  # noqa: BLE001
        return jsonify({'error': str(e)}), 500


if __name__ == '__main__':
    app.run(host='0.0.0.0', port=4300)
