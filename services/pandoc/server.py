import base64, io, json, os, re, subprocess, tempfile, zipfile
from flask import Flask, request, jsonify

from references import format_references
import content as masters
import safety

app = Flask(__name__)
app.config['MAX_CONTENT_LENGTH'] = 200 * 1024 * 1024  # 200MB

FORMAT_EXT = {
    'docx':'.docx','latex':'.tex','markdown':'.md','odt':'.odt',
    'html':'.html','epub':'.epub','jats':'.xml','bibtex':'.bib','bits':'.xml',
}
PANDOC_FROM = {'docx':'docx','latex':'latex','markdown':'markdown','odt':'odt','html':'html','jats':'jats','bits':'jats'}
PANDOC_TO   = {'html':'html5','epub':'epub3','jats':'jats','docx':'docx',
               'latex':'latex','bibtex':'bibtex','markdown':'markdown'}

VARIABLE_KEY = re.compile(r'^[A-Za-z][A-Za-z0-9_-]{0,63}$')
# A BCP 47 language tag, e.g. en, ta, pt-BR, zh-Hant.
LANG_TAG = re.compile(r'^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$')

# JATS tag sets pandoc can write (publisher setting: Publisher Setup ›
# XML & EPUB validation). Plain "jats" is pandoc's alias for archiving.
JATS_FLAVOURS = {'archiving', 'publishing', 'articleauthoring'}
COVER_EXT = {'.png', '.jpg', '.jpeg', '.gif'}

# Schema.org accessibility metadata (EPUB Accessibility 1.1 discovery
# metadata). Pandoc 3.1 doesn't write any, so it's added to the package
# document afterwards. Deliberately modest: no dcterms:conformsTo claim,
# since nothing here verifies WCAG conformance.
A11Y_META = [
    ('schema:accessMode', 'textual'),
    ('schema:accessMode', 'visual'),
    ('schema:accessModeSufficient', 'textual'),
    ('schema:accessibilityFeature', 'structuralNavigation'),
    ('schema:accessibilityFeature', 'alternativeText'),
    ('schema:accessibilityHazard', 'none'),
    ('schema:accessibilitySummary',
     'Text-based article with structured headings for navigation. Figures carry the text alternatives supplied by the authors.'),
]


def _xml_escape(v):
    return v.replace('&', '&amp;').replace('<', '&lt;').replace('>', '&gt;')


def add_epub_accessibility(epub_bytes):
    """Return the EPUB with accessibility <meta> elements added to its OPF
    (mimetype entry kept first and uncompressed, as EPUB requires)."""
    src = zipfile.ZipFile(io.BytesIO(epub_bytes))
    opf_name = next((n for n in src.namelist() if n.endswith('.opf')), None)
    if not opf_name:
        return epub_bytes
    opf = src.read(opf_name).decode('utf-8')
    if 'schema:accessMode' in opf:
        return epub_bytes
    metas = ''.join(f'\n    <meta property="{k}">{_xml_escape(v)}</meta>' for k, v in A11Y_META)
    opf = re.sub(r'</metadata>', lambda m: metas + '\n  ' + m.group(0), opf, count=1)
    out = io.BytesIO()
    with zipfile.ZipFile(out, 'w') as dst:
        for info in src.infolist():
            data = opf.encode('utf-8') if info.filename == opf_name else src.read(info.filename)
            compress = zipfile.ZIP_STORED if info.filename == 'mimetype' else zipfile.ZIP_DEFLATED
            dst.writestr(info, data, compress_type=compress)
    return out.getvalue()

def _safe_path(root, rel):
    rel = str(rel).replace('\\', '/').lstrip()
    if not rel or rel.startswith('/') or re.match(r'^[A-Za-z]:', rel):
        return None
    root_real = os.path.realpath(root)
    full = os.path.realpath(os.path.join(root_real, rel))
    if full == root_real or not full.startswith(root_real + os.sep):
        return None
    return full


def _files_in(root):
    """Every file under ``root``, as a relative path with forward slashes."""
    for dirpath, _, files in os.walk(root):
        for f in files:
            yield os.path.relpath(os.path.join(dirpath, f), root).replace(os.sep, '/')


def _write_resources(tmp, resources):
    for rel, b64 in resources.items():
        target = _safe_path(tmp, rel)
        if target is None:
            raise masters.ContentError(f'Unsafe resource path: {rel}')
        os.makedirs(os.path.dirname(target), exist_ok=True)
        with open(target, 'wb') as fh:
            fh.write(base64.b64decode(b64))


@app.route('/health')
def health():
    r = subprocess.run(['pandoc','--version'], capture_output=True, text=True, timeout=10)
    return jsonify({'status':'ok','pandoc': r.stdout.split('\n')[0]})

@app.route('/convert', methods=['POST'])
def convert():
    try:
        d = request.get_json(force=True)
        in_fmt  = d.get('inputFormat','docx')
        out_fmt = d.get('outputFormat','html')
        content = base64.b64decode(d.get('content',''))
        # Images embedded in the input (e.g. a .docx's word/media/*) are
        # written out as separate files and returned alongside the converted
        # document as {relative/path: base64}, so a LaTeX output can be
        # compiled with the \includegraphics paths it actually references.
        extract_media = bool(d.get('extractMedia'))
        variables = d.get('variables') or {}
        # Structured document metadata (e.g. JATS copyright/licence) — goes
        # through a metadata file because -V/-M can't express nested maps.
        metadata = d.get('metadata') or {}
        if not isinstance(metadata, dict):
            return jsonify({'error': 'metadata must be an object'}), 400
        jats_flavour = d.get('jatsFlavour') or 'archiving'
        if jats_flavour not in JATS_FLAVOURS:
            return jsonify({'error': f'Unknown JATS flavour: {jats_flavour}'}), 400
        language = str(d.get('language') or 'en')
        if not LANG_TAG.match(language):
            return jsonify({'error': f'Invalid language tag: {language}'}), 400
        cover = d.get('epubCover') or None
        epub_a11y = bool(d.get('epubAccessibility'))
        # Files the input refers to (a master's images), {relative/path: base64}.
        resources = d.get('resources') or {}
        if not isinstance(resources, dict):
            return jsonify({'error': 'resources must be an object'}), 400
        if in_fmt not in PANDOC_FROM:
            return jsonify({'error': f'Unsupported input format: {in_fmt}'}), 400
        # Everything a request can get wrong is refused before any conversion runs.
        if cover and out_fmt == 'epub' and str(cover.get('ext', '')).lower() not in COVER_EXT:
            return jsonify({'error': f'EPUB cover must be one of {sorted(COVER_EXT)}'}), 400
        for key in variables:
            if not VARIABLE_KEY.match(str(key)):
                return jsonify({'error': f'Invalid template variable name: {key}'}), 400
        in_ext  = FORMAT_EXT.get(in_fmt,'.bin')
        out_ext = FORMAT_EXT.get(out_fmt,'.txt')

        with tempfile.TemporaryDirectory() as tmp:
            inp = os.path.join(tmp, f'input{in_ext}')
            out = os.path.join(tmp, f'output{out_ext}')
            # A master (X1): BITS is read as one JATS article, a section per part.
            if in_fmt in ('jats', 'bits'):
                try:
                    article = masters.as_article(content)
                    # F0: pandoc drops <label>; keep "Figure 1." in the caption.
                    if out_fmt != 'jats':
                        masters.fold_figure_labels(article)
                    content = masters.ET.tostring(article, encoding='unicode').encode('utf-8')
                except masters.ContentError as e:
                    return jsonify({'error': str(e)}), 400
            open(inp,'wb').write(content)
            try:
                _write_resources(tmp, resources)
            except masters.ContentError as e:
                return jsonify({'error': str(e)}), 400

            writer = f'jats_{jats_flavour}' if out_fmt == 'jats' else PANDOC_TO.get(out_fmt, out_fmt)
            # W20: read in Pandoc's sandbox (the input file only; images
            # inside a .docx/.odt still come out), clean, then write from
            # the cleaned document (see safety.py).
            before = set(_files_in(tmp))
            read = subprocess.run(safety.read_command(inp, PANDOC_FROM[in_fmt]),
                                  capture_output=True, text=True, timeout=120, cwd=tmp)
            if read.returncode != 0:
                return jsonify({'error': read.stderr or 'Conversion failed'}), 500
            extracted = sorted(set(_files_in(tmp)) - before)
            embed = bool(resources) and out_fmt == 'html'
            ast = json.loads(read.stdout)
            notes = safety.clean(ast, safety.fetches(writer, embed), keep_raw=('latex', 'tex') if out_fmt == 'latex' else ())
            if not ast.get('meta'):
                ast['meta'] = {}
            # Structured metadata (e.g. JATS copyright/licence), taken
            # literally: a title is never read as Markdown or HTML.
            for key, value in metadata.items():
                ast['meta'][str(key)] = safety.to_meta(value)
            # Without a language Pandoc writes the server's locale ("C")
            # into an EPUB's dc:language and HTML's lang: say it outright.
            # Not for LaTeX, where it loads a language package our template
            # already sets up (the two clash).
            if 'lang' not in ast['meta'] and out_fmt in ('epub', 'html'):
                ast['meta']['lang'] = safety.to_meta(language)
            safety.sanitize_svg_files(tmp, [f for f in _files_in(tmp) if f in resources or f in extracted])
            cmd = ['pandoc', '-f', 'json', '-t', writer, '-o', out, '--standalone']
            if cover and out_fmt == 'epub':
                ext = str(cover.get('ext', '')).lower()
                cover_path = os.path.join(tmp, f'pubflow-cover{ext}')
                with open(cover_path, 'wb') as fh:
                    fh.write(base64.b64decode(cover.get('content', '')))
                cmd.append(f'--epub-cover-image={cover_path}')
            # A master's HTML carries its images inside, as one file.
            if embed:
                cmd.append('--embed-resources')
            for key, value in variables.items():
                if not VARIABLE_KEY.match(str(key)):
                    return jsonify({'error': f'Invalid template variable name: {key}'}), 400
                cmd += ['-V', f'{key}={value}']

            r = subprocess.run(cmd, input=json.dumps(ast), capture_output=True, text=True, timeout=120, cwd=tmp)
            if r.returncode != 0:
                return jsonify({'error': r.stderr or 'Conversion failed'}), 500

            result = open(out,'rb').read()
            if out_fmt == 'epub' and epub_a11y:
                result = add_epub_accessibility(result)
            media = {}
            if extract_media:
                # The images pandoc took out of the input. Where they land
                # depends on the input: a .docx's under media/, an .odt's
                # under Pictures/.
                for rel in extracted:
                    full = os.path.join(tmp, rel)
                    if os.path.exists(full):
                        media[rel] = base64.b64encode(open(full,'rb').read()).decode()
            warnings = [w for w in (read.stderr + r.stderr).splitlines() if w.strip()] + notes
            return jsonify({'content': base64.b64encode(result).decode(), 'format': out_fmt,
                            'media': media, 'warnings': warnings})

    except subprocess.TimeoutExpired:
        return jsonify({'error': 'Timed out'}), 504
    except Exception as e:
        return jsonify({'error': str(e)}), 500

@app.route('/references', methods=['POST'])
def references():
    d = request.get_json(silent=True) or {}
    items = d.get('items')
    if not isinstance(items, list) or not items:
        return jsonify({'error': 'items must be a non-empty list'}), 400
    try:
        return jsonify({'entries': format_references(str(d.get('style') or ''), items)})
    except ValueError as e:
        return jsonify({'error': str(e)}), 400
    except subprocess.TimeoutExpired:
        return jsonify({'error': 'Timed out'}), 504
    except Exception as e:
        return jsonify({'error': str(e)}), 500

if __name__ == '__main__':
    app.run(host='0.0.0.0', port=4000)


# ── Content masters (X1) ─────────────────────────────────

def _master_reply(root, media=None, notes=None, warnings=None):
    tag = root.tag
    return jsonify({
        'xml': masters.serialise(root), 'root': tag,
        'media': {k: base64.b64encode(v).decode() for k, v in (media or {}).items()},
        'notes': notes or [], 'warnings': warnings or [],
    })


def masters_safe_href(href):
    """A figure's file goes beside the master: relative, never upward."""
    return isinstance(href, str) and bool(href) and not href.startswith('/') and '..' not in href.split('/') \
        and not re.match(r'^[A-Za-z]:|^[a-z]+:', href)


@app.route('/master', methods=['POST'])
def build_master():
    """{kind: jats|book|part, inputFormat: docx|odt|latex|markdown|xml,
    content (base64), meta, jatsFlavour, figures?} -> the master and its
    images. figures (F0): approved artwork to put in place, [{number, label,
    href, caption, altText, filename}]; the files themselves are the worker's."""
    try:
        d = request.get_json(force=True)
        meta = d.get('meta') or {}
        if not isinstance(meta, dict):
            return jsonify({'error': 'meta must be an object'}), 400
        figures = d.get('figures') or []
        if not isinstance(figures, list) or not all(
                isinstance(f, dict) and isinstance(f.get('number'), int) and masters_safe_href(f.get('href')) for f in figures):
            return jsonify({'error': 'figures must be a list of {number, href, ...} with a relative href'}), 400
        with tempfile.TemporaryDirectory() as tmp:
            root, media, notes, warnings = masters.build(
                d.get('kind'), meta, d.get('inputFormat'), base64.b64decode(d.get('content', '')), tmp,
                d.get('jatsFlavour') or 'archiving', figures)
            return _master_reply(root, media, notes, warnings)
    except masters.ContentError as e:
        return jsonify({'error': str(e)}), 422
    except subprocess.TimeoutExpired:
        return jsonify({'error': 'Timed out'}), 504
    except Exception as e:  # noqa: BLE001
        return jsonify({'error': str(e)}), 500


@app.route('/assemble', methods=['POST'])
def assemble_master():
    """{meta, parts: [fragment xml...] in reading order, intro?: book xml} -> BITS book."""
    try:
        d = request.get_json(force=True)
        parts = d.get('parts') or []
        if not isinstance(parts, list):
            return jsonify({'error': 'parts must be a list'}), 400
        root = masters.assemble(d.get('meta') or {}, parts, d.get('intro'))
        return _master_reply(root, notes=masters.check_ids(root))
    except masters.ContentError as e:
        return jsonify({'error': str(e)}), 422
    except Exception as e:  # noqa: BLE001
        return jsonify({'error': str(e)}), 500


@app.route('/editing-copy', methods=['POST'])
def editing_copy():
    """{xml, resources} -> a Word file of the master's body, to edit."""
    try:
        d = request.get_json(force=True)
        with tempfile.TemporaryDirectory() as tmp:
            _write_resources(tmp, d.get('resources') or {})
            docx = masters.editing_copy(d.get('xml', ''), tmp)
            return jsonify({'content': base64.b64encode(docx).decode()})
    except masters.ContentError as e:
        return jsonify({'error': str(e)}), 422
    except subprocess.TimeoutExpired:
        return jsonify({'error': 'Timed out'}), 504
    except Exception as e:  # noqa: BLE001
        return jsonify({'error': str(e)}), 500
