"""What a reference PDF is compared on (X6 language golden files).

A PDF's bytes change on every compile (creation date, document id), so the
golden check compares this fingerprint instead: page count and sizes, the
fonts embedded (subset prefixes dropped) and the text of each page as
extracted. A font that drops or misorders characters changes the text; a
font swap changes the font list. Whether the pages *look* right is G3's
visual comparison, not this.

Usage: python pdf_fingerprint.py <file.pdf>   -> JSON on stdout
       python pdf_fingerprint.py --version    -> the PyMuPDF/MuPDF versions
"""
import json
import re
import sys
import unicodedata


def fingerprint(path):
    import pymupdf
    doc = pymupdf.open(path)
    fonts, pages = set(), []
    for page in doc:
        for f in page.get_fonts(full=False):
            fonts.add(re.sub(r'^[A-Z]{6}\+', '', f[3]))
        text = unicodedata.normalize('NFC', page.get_text('text'))
        lines = [re.sub(r'\s+', ' ', ln).strip() for ln in text.splitlines()]
        pages.append({
            'size': [round(page.rect.width, 1), round(page.rect.height, 1)],
            'lines': [ln for ln in lines if ln],
        })
    return {'pageCount': len(pages), 'fonts': sorted(fonts), 'pages': pages}


def versions():
    import pymupdf
    return {'pymupdf': pymupdf.VersionBind, 'mupdf': pymupdf.VersionFitz}


if __name__ == '__main__':
    out = versions() if sys.argv[1:] == ['--version'] else fingerprint(sys.argv[1])
    sys.stdout.reconfigure(encoding='utf-8')
    print(json.dumps(out, ensure_ascii=False, indent=2))
