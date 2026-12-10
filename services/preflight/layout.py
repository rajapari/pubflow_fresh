"""Page-layout checks on a typeset PDF: what a careful typesetter looks for
before the proof goes out. Advice only; the status is never 'fail'."""
import re
from collections import Counter

import pymupdf

BOLD = 16  # PyMuPDF span flag
CAPTION = re.compile(r'^\s*(fig(ure)?|table|box|scheme)\b', re.I)
SENTENCE_END = re.compile(r'[.!?:;]["”’)\]]?\s*(\[\d[\d,–-]*\])?$')


class Line:
    __slots__ = ('x0', 'y0', 'x1', 'y1', 'text', 'size', 'bold')

    def __init__(self, bbox, text, size, bold):
        self.x0, self.y0, self.x1, self.y1 = bbox
        self.text, self.size, self.bold = text, size, bold


def _lines(page):
    out = []
    for block in page.get_text('dict')['blocks']:
        rows = []
        for ln in block.get('lines', []):
            spans = [s for s in ln['spans'] if s['text'].strip()]
            if not spans or abs(ln['dir'][1]) > 0.1:  # rotated text
                continue
            rows.append(ln['bbox'] + (spans,))
        # A justified line can arrive in pieces: join those on one baseline.
        merged = []
        for x0, y0, x1, y1, spans in sorted(rows, key=lambda r: (round(r[3]), r[0])):
            last = merged[-1] if merged else None
            if last and abs(last[3] - y1) < 2 and x0 - last[2] < 25:
                last[2], last[4] = max(last[2], x1), last[4] + spans
            else:
                merged.append([x0, y0, x1, y1, spans])
        for x0, y0, x1, y1, spans in merged:
            main = max(spans, key=lambda s: len(s['text']))
            text = ' '.join(s['text'] for s in spans)
            out.append(Line((x0, y0, x1, y1), re.sub(r'\s+', ' ', text).strip(), round(main['size'], 1),
                            all(s['flags'] & BOLD or 'bold' in s['font'].lower() for s in spans)))
    return sorted(out, key=lambda l: (l.y0, l.x0))


def _without_running_heads(pages, heights):
    """Headers, footers and page numbers repeat at the same height."""
    seen = Counter()
    for lines in pages:
        for k in {(re.sub(r'\d+', '#', l.text), round(l.y0 / 3)) for l in lines}:
            seen[k] += 1

    def keep(l, h, outer):
        # Wide margins put them well inside the page: the outermost lines count too.
        edge = l.y1 < h * 0.1 or l.y0 > h * 0.9 or any(l is o for o in outer)
        if edge and re.fullmatch(r'[\divxlc\s./|–-]{1,12}', l.text, re.I):
            return False
        return not (edge and len(pages) > 1 and seen[(re.sub(r'\d+', '#', l.text), round(l.y0 / 3))] >= max(2, len(pages) * 0.3))
    return [[l for l in lines if keep(l, h, lines[:2] + lines[-2:])] for lines, h in zip(pages, heights)]


def _places(found, limit=8):
    pages = sorted(set(found))
    shown = ', '.join(map(str, pages[:limit]))
    return f'page{"s" if len(pages) > 1 else ""} {shown}{" and more" if len(pages) > limit else ""}'


def check_layout(pdf_bytes):
    doc = pymupdf.open(stream=pdf_bytes, filetype='pdf')
    checks = []

    def add(check_id, label, problem=None, ok=''):
        checks.append({'id': check_id, 'label': label, 'status': 'warn' if problem else 'pass', 'detail': problem or ok})

    blank, unresolved = [], []
    raw = []
    for n, page in enumerate(doc, 1):
        text = page.get_text()
        if not text.strip() and not page.get_images() and not page.get_cdrawings():
            blank.append(n)
        # Only LaTeX's own marks: "??" from \ref, "[?]" from \cite.
        if re.search(r'(?<![?!])\?\?(?![?!])|\[\?(?:,\s*\?)*\]', text):
            unresolved.append(n)
        raw.append(_lines(page))
    pages = _without_running_heads(raw, [p.rect.height for p in doc])

    add('blank_pages', 'Blank pages', f'Blank: {_places(blank)}' if blank else None, 'None')
    add('unresolved', 'Cross-references and citations',
        f'Unresolved ("??" or "[?]") on {_places(unresolved)}' if unresolved else None, 'All resolved')

    sizes = Counter()
    for lines in pages:
        for l in lines:
            sizes[l.size] += len(l.text)
    if not sizes:
        checks.append({'id': 'text', 'label': 'Text', 'status': 'warn', 'detail': 'There is no text that can be read in this PDF'})
        return _report(checks, doc.page_count)
    body = sizes.most_common(1)[0][0]

    def is_body(l):
        return abs(l.size - body) <= 0.4

    widths = sorted(l.x1 - l.x0 for lines in pages for l in lines if is_body(l) and len(l.text) > 20)
    measure = widths[int(len(widths) * 0.8)] if widths else 0
    page_width = doc[0].rect.width
    two_columns = 0 < measure < page_width * 0.45

    widows, orphans, stranded, overrun, ladders, cut = [], [], [], [], [], []
    columns = []  # (page, lines) in reading order
    for n, lines in enumerate(pages, 1):
        mid = doc[n - 1].rect.width / 2
        if two_columns:
            columns.append((n, [l for l in lines if l.x0 < mid - 5 and l.x1 < mid + 15]))
            columns.append((n, [l for l in lines if l.x0 >= mid - 5]))
        else:
            columns.append((n, lines))
        w = doc[n - 1].rect.width
        if any(l.x1 > w - 3 or l.x0 < 3 for l in lines):
            cut.append(n)
    columns = [(n, c) for n, c in columns if c]

    edges = {}
    for side in ((0, 1) if two_columns else (0,)):
        body_lines = [l for i, (n, c) in enumerate(columns) for l in c if is_body(l) and len(l.text) > 20
                      and (not two_columns or (l.x0 >= doc[n - 1].rect.width / 2 - 5) == bool(side))]
        if len(body_lines) < 10:
            continue
        left = Counter(round(l.x0) for l in body_lines).most_common(1)[0][0]
        right, hits = Counter(round(l.x1) for l in body_lines).most_common(1)[0]
        near = sum(1 for l in body_lines if abs(l.x1 - right) <= 2)
        # Odd and even pages may have different margins; only trust an edge
        # most lines share (which also means the text is justified).
        edges[side] = (left, right, near / len(body_lines) > 0.4)

    def side_of(n, c):
        return int(two_columns and c[0].x0 >= doc[n - 1].rect.width / 2 - 5)

    for i, (n, c) in enumerate(columns):
        edge = edges.get(side_of(n, c))
        if not edge or not edge[2]:
            continue
        left, right, _ = edge
        full = lambda l: l.x1 >= right - 4  # noqa: E731

        for l in c:
            if is_body(l) and right + 5 < l.x1 < right + 60 and l.x0 <= left + 30 and len(l.text) > 20:
                overrun.append(n)
        run = 0
        for l in c:
            run = run + 1 if is_body(l) and re.search(r'\w[-‐]$', l.text) else 0
            if run == 4:
                ladders.append(n)

        leading = Counter(round(b.y0 - a.y0, 1) for a, b in zip(c, c[1:]) if is_body(a) and is_body(b) and 0 < b.y0 - a.y0 < body * 2.5)
        step = leading.most_common(1)[0][0] if leading else body * 1.2

        if i + 1 < len(columns):
            last = c[-1]
            if (last.bold or last.size > body * 1.08) and last.size >= body - 0.4 and len(last.text) < 120 \
                    and not CAPTION.match(last.text) and not is_caption_tail(c):
                stranded.append(n)
            nxt = columns[i + 1][1]
            first = nxt[0]
            runs_on = is_body(last) and is_body(first) and full(last) and not SENTENCE_END.search(last.text)
            if runs_on and len(c) > 2:
                prev = c[-2]
                starts_here = last.x0 > left + 5 and prev.x0 <= left + 2 or last.y0 - prev.y0 > step * 1.35
                if starts_here and is_body(prev):
                    orphans.append(n)
            if runs_on and len(nxt) > 1:
                e2 = edges.get(side_of(columns[i + 1][0], nxt))
                if e2 and first.x1 < e2[1] - (e2[1] - e2[0]) * 0.1:
                    second = nxt[1]
                    if second.x0 > e2[0] + 5 or second.y0 - first.y0 > step * 1.35 or not is_body(second):
                        widows.append(columns[i + 1][0])

    add('stranded_headings', 'Headings at the foot of a page', f'A heading is left alone at the bottom of {_places(stranded)}' if stranded else None, 'None')
    add('widows', 'Widows', f'The last line of a paragraph stands alone at the top of {_places(widows)}' if widows else None, 'None')
    add('orphans', 'Orphans', f'The first line of a paragraph stands alone at the foot of {_places(orphans)}' if orphans else None, 'None')
    add('overrun', 'Lines past the margin',
        f'Text runs off the page on {_places(cut)}' if cut else f'Lines stick out into the margin on {_places(overrun)}' if overrun else None, 'None')
    add('ladders', 'Hyphens in a row', f'Four or more lines in a row end in a hyphen on {_places(ladders)}' if ladders else None, 'None')
    if doc.page_count > 2:
        tail = [l for l in pages[-1]]
        add('last_page', 'Last page', f'The last page has only {len(tail)} line{"s" if len(tail) != 1 else ""}; try to pull them back'
            if 0 < len(tail) <= 4 and not doc[-1].get_images() else None, 'Fine')
    return _report(checks, doc.page_count)


def is_caption_tail(column):
    """The bold tail of a caption isn't a heading."""
    return any(CAPTION.match(l.text) for l in column[-4:])


def _report(checks, pages):
    return {'status': 'warn' if any(c['status'] == 'warn' for c in checks) else 'pass', 'checks': checks, 'pages': pages}
