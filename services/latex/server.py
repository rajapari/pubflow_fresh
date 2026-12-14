import base64, io, os, re, subprocess, tempfile, zipfile
from flask import Flask, request, jsonify

import texjail

app = Flask(__name__)
# Set in the image (start.sh): compiles go through the sandbox launcher.
JAILED = bool(os.environ.get('TEXJAIL_SOCKET'))
app.config['MAX_CONTENT_LENGTH'] = 200 * 1024 * 1024  # 200MB — ported .cls resources can embed fonts

MAX_UNPACKED_BYTES = 500 * 1024 * 1024
MAX_ARCHIVE_FILES = 5000
PREFERRED_MAIN = ('main.tex', 'manuscript.tex', 'paper.tex', 'article.tex', 'ms.tex')


def _safe_path(root, rel):
    """Resolve rel under root, or None if it escapes root (absolute path, ..)."""
    rel = str(rel).replace('\\', '/').lstrip()
    if not rel or rel.startswith('/') or re.match(r'^[A-Za-z]:', rel):
        return None
    root_real = os.path.realpath(root)
    full = os.path.realpath(os.path.join(root_real, rel))
    if full != root_real and not full.startswith(root_real + os.sep):
        return None
    return full


def _write_file(root, rel, data):
    target = _safe_path(root, rel)
    if target is None:
        raise ValueError(f'Unsafe file path: {rel}')
    os.makedirs(os.path.dirname(target), exist_ok=True)
    with open(target, 'wb') as f:
        f.write(data)


def _extract_archive(data, name, dest):
    ext = name.lower().rsplit('.', 1)[-1] if '.' in name else ''
    if ext == 'zip':
        with zipfile.ZipFile(io.BytesIO(data)) as z:
            infos = [i for i in z.infolist() if not i.is_dir()]
            if len(infos) > MAX_ARCHIVE_FILES or sum(i.file_size for i in infos) > MAX_UNPACKED_BYTES:
                raise ValueError('Archive is too large to typeset')
            for info in infos:
                with z.open(info) as src:
                    _write_file(dest, info.filename, src.read())
    elif ext == '7z':
        import py7zr
        with py7zr.SevenZipFile(io.BytesIO(data)) as z:
            entries = [e for e in z.list() if not e.is_directory]
            if len(entries) > MAX_ARCHIVE_FILES or sum(e.uncompressed or 0 for e in entries) > MAX_UNPACKED_BYTES:
                raise ValueError('Archive is too large to typeset')
            for e in entries:
                if _safe_path(dest, e.filename) is None:
                    raise ValueError(f'Unsafe file path: {e.filename}')
            z.extractall(path=dest)
    else:
        raise ValueError(f'Unsupported archive type ".{ext}" — upload a .zip or .7z bundle, or a single .tex file')


def _find_main_tex(root):
    candidates = []
    for dirpath, _, files in os.walk(root):
        for f in files:
            if not f.lower().endswith('.tex'):
                continue
            path = os.path.join(dirpath, f)
            text = open(path, encoding='utf-8', errors='ignore').read()
            # Ignore commented-out lines so a template's "% \documentclass" doesn't count.
            body = '\n'.join(l for l in text.splitlines() if not l.lstrip().startswith('%'))
            if '\\documentclass' in body and '\\begin{document}' in body:
                candidates.append(path)
    if not candidates:
        raise ValueError('No main .tex file found in the archive (none contains both \\documentclass and \\begin{document})')
    preferred = [c for c in candidates if os.path.basename(c).lower() in PREFERRED_MAIN]
    pool = preferred or candidates
    pool.sort(key=lambda p: (os.path.relpath(p, root).count(os.sep), len(p)))
    return pool[0]


# Packages whose version changes what a PDF looks like. The language golden
# files (apps/worker/test/golden) record these, so an image rebuild that
# pulls a newer TeX Live or font package fails CI until the new outputs are
# approved.
FONT_PACKAGES = ('texlive-luatex', 'texlive-xetex', 'texlive-lang-all', 'texlive-fonts-recommended',
                 'fonts-noto-core', 'fonts-noto-color-emoji')


def _first_line(cmd):
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=10)
        return (r.stdout or r.stderr).strip().split('\n')[0]
    except (OSError, subprocess.TimeoutExpired):
        return None


def _package_versions():
    try:
        r = subprocess.run(['dpkg-query', '-W', '-f=${Package} ${Version}\n', *FONT_PACKAGES],
                           capture_output=True, text=True, timeout=10)
    except (OSError, subprocess.TimeoutExpired):
        return {}
    return dict(line.split(' ', 1) for line in r.stdout.splitlines() if ' ' in line)


@app.route('/health')
def health():
    return jsonify({'status': 'ok', 'engine': 'xelatex', 'engines': ['xelatex', 'lualatex', 'pdflatex'],
                    # W20: compiles run through the sandbox launcher.
                    'sandbox': JAILED and os.path.exists(os.environ['TEXJAIL_SOCKET']),
                    'versions': {'lualatex': _first_line(['lualatex', '--version']),
                                 'xelatex': _first_line(['xelatex', '--version']),
                                 'packages': _package_versions()}})

@app.route('/compile', methods=['POST'])
def compile_latex():
    try:
        d      = request.get_json(force=True)
        # Accept both keys: the worker historically sent 'latex'.
        source = d.get('source') or d.get('latex', '')
        # A multi-file LaTeX bundle (.zip/.7z) instead of a single source.
        archive = d.get('archive')
        archive_name = d.get('archiveName') or 'bundle.zip'
        engine = d.get('engine', 'xelatex')
        passes = min(int(d.get('passes', 2)), 4)
        # Extra files compiled alongside the source (ported .cls templates,
        # images extracted from a converted Word file, .bib files…):
        # {relative/path: base64}, written relative to the main .tex file.
        resources = d.get('resources') or {}

        if engine not in ['xelatex', 'lualatex', 'pdflatex']:
            return jsonify({'error': 'Invalid engine'}), 400
        if not archive and not source.strip():
            return jsonify({'error': 'No LaTeX source provided'}), 400

        # In the image, TMPDIR is the launcher's work area (texjail.py).
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
            src_root = os.path.join(tmp, 'src')
            os.makedirs(src_root)
            try:
                if archive:
                    _extract_archive(base64.b64decode(archive), archive_name, src_root)
                    tex = _find_main_tex(src_root)
                else:
                    tex = os.path.join(src_root, 'doc.tex')
                    open(tex, 'w', encoding='utf-8').write(source)
                work = os.path.dirname(tex)
                for fname, b64 in resources.items():
                    _write_file(work, fname, base64.b64decode(b64))
            except (ValueError, zipfile.BadZipFile) as e:
                return jsonify({'error': str(e), 'errors': [str(e)]}), 400

            stem = os.path.splitext(os.path.basename(tex))[0]
            pdf = os.path.join(work, f'{stem}.pdf')

            def run_tool(tool, timeout):
                # W20: in the image every step runs as its own user through
                # the launcher; without it (tests), the same command directly.
                if JAILED:
                    return texjail.call(tool, engine, work, tex, timeout)
                return subprocess.run(texjail.build_command(tool, engine, work, tex),
                                      capture_output=True, text=True, timeout=timeout, cwd=work)

            def run_pass(n):
                r = run_tool('engine', 240)
                logs.append(f'Pass {n}:\n{r.stdout}')
                return r.returncode == 0

            logs = []
            if not run_pass(1):
                return jsonify({'error': 'Compile failed on pass 1', 'log': '\n'.join(logs),
                                'errors': ['Compile failed on pass 1'], 'logs': '\n'.join(logs)}), 500

            # A bundle that cites from a .bib file needs BibTeX between passes,
            # or every citation renders as [?] and the reference list is empty.
            aux = os.path.join(work, f'{stem}.aux')
            if os.path.exists(aux) and '\\bibdata' in open(aux, encoding='utf-8', errors='ignore').read():
                b = run_tool('bibtex', 120)
                logs.append(f'BibTeX:\n{b.stdout}{b.stderr}')
                passes = max(passes, 3)

            # Every pass matters, not just the first: passes 2+ resolve
            # cross-refs/TOC/bibliography, and a failure there must not be
            # hidden behind a stale PDF from an earlier pass.
            for i in range(2, passes + 1):
                if not run_pass(i):
                    return jsonify({'error': f'Compile failed on pass {i}', 'log': '\n'.join(logs),
                                    'errors': [f'Compile failed on pass {i}'], 'logs': '\n'.join(logs)}), 500

            # Every pass exited cleanly, yet there's no PDF (or a 0-byte one,
            # which LuaLaTeX can leave behind): the document produced no
            # pages — almost always an empty manuscript. Existence alone
            # isn't success.
            if not os.path.exists(pdf) or os.path.getsize(pdf) == 0:
                message = 'The document produced no pages — the manuscript appears to be empty'
                return jsonify({'error': message, 'log': '\n'.join(logs),
                                'errors': [message], 'logs': '\n'.join(logs)}), 422

            # TeX doesn't fail on a character the font has no glyph for — it
            # drops it and carries on, so a PDF can "succeed" with whole
            # paragraphs of non-Latin text silently missing. Report them.
            log_path = os.path.join(work, f'{stem}.log')
            log_text = open(log_path, encoding='utf-8', errors='ignore').read() if os.path.exists(log_path) else ''
            missing = sorted(set(re.findall(r'Missing character: There is no (.+?) in font', log_text)))
            warnings = [f'No glyph for {m} in the selected fonts' for m in missing[:50]]

            pdf_bytes = open(pdf,'rb').read()
            return jsonify({'pdf': base64.b64encode(pdf_bytes).decode(),
                            'size': len(pdf_bytes),
                            'logs': '\n'.join(logs),
                            'errors': [],
                            'warnings': warnings,
                            'metadata': {'engine': engine, 'passes': passes,
                                         'mainFile': os.path.relpath(tex, src_root).replace(os.sep, '/'),
                                         'missingGlyphs': len(missing)}})

    except subprocess.TimeoutExpired:
        return jsonify({'error': 'Timed out (240s)'}), 504
    except Exception as e:
        return jsonify({'error': str(e)}), 500

if __name__ == '__main__':
    app.run(host='0.0.0.0', port=5001)
