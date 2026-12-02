import base64, os, re, subprocess, tempfile
from flask import Flask, request, jsonify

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
        in_ext  = FORMAT_EXT.get(in_fmt,'.bin')
        out_ext = FORMAT_EXT.get(out_fmt,'.txt')

        with tempfile.TemporaryDirectory() as tmp:
            inp = os.path.join(tmp, f'input{in_ext}')
            out = os.path.join(tmp, f'output{out_ext}')
            open(inp,'wb').write(content)

            cmd = ['pandoc', inp,
                   '-f', PANDOC_FROM.get(in_fmt, in_fmt),
                   '-t', PANDOC_TO.get(out_fmt, out_fmt),
                   '-o', out, '--standalone']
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
            media = {}
            if extract_media:
                # Everything pandoc wrote besides the input/output is extracted
                # media. Where it lands depends on the input: a .docx's images
                # come out under media/, an .odt's under Pictures/.
                for dirpath, _, files in os.walk(tmp):
                    for f in files:
                        full = os.path.join(dirpath, f)
                        if full in (inp, out):
                            continue
                        rel = os.path.relpath(full, tmp).replace(os.sep, '/')
                        media[rel] = base64.b64encode(open(full,'rb').read()).decode()
            return jsonify({'content': base64.b64encode(result).decode(), 'format': out_fmt,
                            'media': media, 'warnings': [w for w in r.stderr.splitlines() if w.strip()]})

    except subprocess.TimeoutExpired:
        return jsonify({'error': 'Timed out'}), 504
    except Exception as e:
        return jsonify({'error': str(e)}), 500

if __name__ == '__main__':
    app.run(host='0.0.0.0', port=4000)
