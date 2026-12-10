import base64, io, json, os, re, subprocess, tempfile, zipfile
from flask import Flask, request, jsonify

from references import format_references

app = Flask(__name__)
app.config['MAX_CONTENT_LENGTH'] = 200 * 1024 * 1024  # 200MB

FORMAT_EXT = {
    'docx':'.docx','latex':'.tex','markdown':'.md','odt':'.odt',
    'html':'.html','epub':'.epub','jats':'.xml','bibtex':'.bib',
}
PANDOC_FROM = {'docx':'docx','latex':'latex','markdown':'markdown','odt':'odt','html':'html'}
PANDOC_TO   = {'html':'html5','epub':'epub3','jats':'jats','docx':'docx',
               'latex':'latex','bibtex':'bibtex','markdown':'markdown'}

VARIABLE_KEY = re.compile(r'^[A-Za-z][A-Za-z0-9_-]{0,63}$')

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
        cover = d.get('epubCover') or None
        epub_a11y = bool(d.get('epubAccessibility'))
        in_ext  = FORMAT_EXT.get(in_fmt,'.bin')
        out_ext = FORMAT_EXT.get(out_fmt,'.txt')

        with tempfile.TemporaryDirectory() as tmp:
            inp = os.path.join(tmp, f'input{in_ext}')
            out = os.path.join(tmp, f'output{out_ext}')
            open(inp,'wb').write(content)

            writer = f'jats_{jats_flavour}' if out_fmt == 'jats' else PANDOC_TO.get(out_fmt, out_fmt)
            cmd = ['pandoc', inp,
                   '-f', PANDOC_FROM.get(in_fmt, in_fmt),
                   '-t', writer,
                   '-o', out, '--standalone']
            if metadata:
                meta_path = os.path.join(tmp, 'pubflow-meta.json')  # JSON is valid YAML
                with open(meta_path, 'w', encoding='utf-8') as fh:
                    json.dump(metadata, fh)
                cmd.append(f'--metadata-file={meta_path}')
            if cover and out_fmt == 'epub':
                ext = str(cover.get('ext', '')).lower()
                if ext not in COVER_EXT:
                    return jsonify({'error': f'EPUB cover must be one of {sorted(COVER_EXT)}'}), 400
                cover_path = os.path.join(tmp, f'pubflow-cover{ext}')
                with open(cover_path, 'wb') as fh:
                    fh.write(base64.b64decode(cover.get('content', '')))
                cmd.append(f'--epub-cover-image={cover_path}')
            if extract_media:
                cmd.append('--extract-media=.')
            for key, value in variables.items():
                if not VARIABLE_KEY.match(str(key)):
                    return jsonify({'error': f'Invalid template variable name: {key}'}), 400
                cmd += ['-V', f'{key}={value}']

            r = subprocess.run(cmd, capture_output=True, text=True, timeout=120, cwd=tmp)
            if r.returncode != 0:
                return jsonify({'error': r.stderr or 'Conversion failed'}), 500

            result = open(out,'rb').read()
            if out_fmt == 'epub' and epub_a11y:
                result = add_epub_accessibility(result)
            media = {}
            if extract_media:
                # Everything pandoc wrote besides the input/output is extracted
                # media. Where it lands depends on the input: a .docx's images
                # come out under media/, an .odt's under Pictures/.
                for dirpath, _, files in os.walk(tmp):
                    for f in files:
                        full = os.path.join(dirpath, f)
                        if full in (inp, out) or f.startswith('pubflow-'):
                            continue
                        rel = os.path.relpath(full, tmp).replace(os.sep, '/')
                        media[rel] = base64.b64encode(open(full,'rb').read()).decode()
            return jsonify({'content': base64.b64encode(result).decode(), 'format': out_fmt,
                            'media': media, 'warnings': [w for w in r.stderr.splitlines() if w.strip()]})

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
