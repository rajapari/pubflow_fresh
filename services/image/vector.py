"""Vector artwork (EPS, PDF, SVG): converts it to a PDF the typesetter can
place, makes a preview picture, and reports what would spoil it in print."""
import os
import re
import subprocess
import tempfile

import pymupdf as fitz

PREVIEW_MAX_PX = 1600
HAIRLINE_PT = 0.25
TIMEOUT = 90

BASE14 = re.compile(r'^(helvetica|arial|courier|times|symbol|zapfdingbats)', re.I)


class Unreadable(Exception):
    """Damaged, empty or not what its name says. The message is for people."""


def _run(cmd, cwd):
    try:
        return subprocess.run(cmd, capture_output=True, timeout=TIMEOUT, cwd=cwd)
    except subprocess.TimeoutExpired:
        raise Unreadable('the drawing is too complex to convert')


def _eps_to_pdf(data, tmp):
    # DOS EPS files carry a binary header and preview; the PostScript starts
    # where the header says.
    if data[:4] == b'\xc5\xd0\xd3\xc6':
        start, length = int.from_bytes(data[4:8], 'little'), int.from_bytes(data[8:12], 'little')
        data = data[start:start + length]
    with open(os.path.join(tmp, 'in.eps'), 'wb') as fh:
        fh.write(data)
    # SAFER (the default) keeps the PostScript program away from the disk.
    r = _run(['gs', '-dSAFER', '-dBATCH', '-dNOPAUSE', '-dEPSCrop', '-sDEVICE=pdfwrite',
              '-dAutoRotatePages=/None', '-dColorConversionStrategy=/LeaveColorUnchanged',
              '-dDownsampleColorImages=false', '-dDownsampleGrayImages=false', '-dDownsampleMonoImages=false',
              '-sOutputFile=out.pdf', 'in.eps'], tmp)
    out = os.path.join(tmp, 'out.pdf')
    log = (r.stdout + r.stderr).decode('utf-8', 'replace')
    if r.returncode != 0 or not os.path.exists(out):
        raise Unreadable('the EPS file could not be opened')
    missing = sorted(set(re.findall(r'Substituting font (?:\S+ )?for (\S+?)\.?\s', log + ' ')))
    with open(out, 'rb') as fh:
        return fh.read(), missing


def _svg_to_pdf(data, tmp):
    with open(os.path.join(tmp, 'in.svg'), 'wb') as fh:
        fh.write(data)
    # librsvg doesn't load anything from the network or outside this folder.
    r = _run(['rsvg-convert', '--format=pdf', '--output=out.pdf', 'in.svg'], tmp)
    out = os.path.join(tmp, 'out.pdf')
    if r.returncode != 0 or not os.path.exists(out):
        raise Unreadable('the SVG file could not be opened')
    with open(out, 'rb') as fh:
        return fh.read()


def _svg_problems(data):
    text = data.decode('utf-8', 'ignore')
    out = []
    if re.search(r'<text[\s>]', text):
        fonts = sorted({f.strip(' \'"') for m in re.findall(r'font-family\s*[:=]\s*["\']?([^;"\'>]+)', text)
                        for f in m.split(',')[:1] if f.strip(' \'"')})
        named = f' ({", ".join(fonts[:4])})' if fonts else ''
        out.append(f'The text uses fonts that are not in the file{named}, so it may look different. Convert the text to outlines, or send a PDF with fonts embedded.')
    if re.search(r'<image[^>]+href\s*=\s*["\'](?!data:|#)', text):
        out.append('It points to a picture kept outside the file, which will be missing.')
    return out


def _colour(page):
    ops = page.read_contents()
    if re.search(rb'(?<![\w.])k\b|(?<![\w.])K\b', ops) and not re.search(rb'[\d.]\s+(?:rg|RG)\b', ops):
        return 'CMYK'
    for m in re.finditer(rb'([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+(?:rg|RG)\b', ops):
        if len({m.group(1), m.group(2), m.group(3)}) > 1:
            return 'RGB'
    return 'GRAYSCALE' if not page.get_images() else None


def check(data, kind, min_dpi):
    """kind: eps | pdf | svg."""
    issues = []
    with tempfile.TemporaryDirectory() as tmp:
        if kind == 'eps':
            pdf, missing = _eps_to_pdf(data, tmp)
            if missing:
                issues.append(f'Fonts are missing from the file and were replaced: {", ".join(missing[:5])}. Embed them or convert the text to outlines.')
        elif kind == 'svg':
            issues += _svg_problems(data)
            pdf = _svg_to_pdf(data, tmp)
        elif kind == 'pdf':
            pdf = data
        else:
            raise ValueError(f'Unknown kind: {kind}')

    try:
        doc = fitz.open(stream=pdf, filetype='pdf')
    except Exception:
        raise Unreadable('the PDF file could not be opened')
    if doc.needs_pass:
        raise Unreadable('the PDF is protected by a password')
    if doc.page_count == 0:
        raise Unreadable('the file has no pages')
    if doc.page_count > 1:
        issues.append(f'The file has {doc.page_count} pages. Send one figure per file.')

    page = doc[0]
    if kind == 'pdf':
        loose = sorted({f[3].split('+')[-1] for f in page.get_fonts() if f[1] == 'n/a' and not BASE14.match(f[3])})
        if loose:
            issues.append(f'Fonts are not embedded: {", ".join(loose[:5])}. Embed them or convert the text to outlines.')

    lowest = None
    covered = 0.0
    for info in page.get_image_info():
        x0, y0, x1, y1 = info['bbox']
        width_in = max(x1 - x0, 1e-6) / 72
        if (x1 - x0) < 18 or info['width'] < 20:  # icons, pattern tiles
            continue
        covered = max(covered, (x1 - x0) * (y1 - y0) / max(page.rect.get_area(), 1e-6))
        dpi = round(info['width'] / width_in)
        lowest = dpi if lowest is None else min(lowest, dpi)
    drawings = page.get_cdrawings()
    if lowest is not None and covered > 0.8 and len(drawings) < 5:
        issues.append('This is a picture saved as a drawing file, so it won\'t stay sharp when enlarged. Send the original drawing if there is one.')
    if lowest is not None and min_dpi and lowest < min_dpi:
        issues.append(f'It contains a picture at {lowest} dpi; print needs at least {min_dpi} dpi.')
    thin = [d['width'] for d in drawings if d.get('width') is not None and 0 <= d['width'] < HAIRLINE_PT and d.get('type') in ('s', 'fs')]
    if thin:
        issues.append(f'{len(thin)} line{"s are" if len(thin) > 1 else " is"} thinner than {HAIRLINE_PT} pt and may not print.')
    if not drawings and lowest is None and not page.get_text().strip():
        raise Unreadable('the drawing is empty')

    scale = min(PREVIEW_MAX_PX / max(page.rect.width, page.rect.height, 1), 300 / 72)
    preview = page.get_pixmap(matrix=fitz.Matrix(scale, scale), alpha=False).tobytes('png')
    return {
        'pdf': pdf, 'preview': preview, 'issues': issues,
        'colorMode': 'RGB' if kind == 'svg' else _colour(page),
        'widthMm': round(page.rect.width * 25.4 / 72), 'heightMm': round(page.rect.height * 25.4 / 72),
        'pages': doc.page_count,
    }
