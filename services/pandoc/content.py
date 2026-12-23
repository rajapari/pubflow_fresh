"""Content masters (X1).

Every article is kept as JATS 1.3, every book as BITS 2.1, and every
chapter or entry of an edited book as a BITS fragment (<book-part-wrapper>)
that is assembled into its book. Word, ODT, LaTeX and Markdown are inputs;
PDF, EPUB and HTML are generated from the master and never edited.

The front matter (title, people, abstract, keywords, identifiers, licence)
always comes from PubFlow's record, sent as `meta`; the body comes from the
file. An edit therefore changes the text, and the record changes the front.
"""
import json, os, re, subprocess, unicodedata
import xml.etree.ElementTree as ET

import safety

XLINK = 'http://www.w3.org/1999/xlink'
MML = 'http://www.w3.org/1998/Math/MathML'
ET.register_namespace('xlink', XLINK)
ET.register_namespace('mml', MML)

JATS_DOCTYPES = {
    # MathML 3: what pandoc writes for equations.
    'archiving': ('-//NLM//DTD JATS (Z39.96) Journal Archiving and Interchange DTD with MathML3 v1.3 20210610//EN', 'JATS-archivearticle1-3-mathml3.dtd'),
    'publishing': ('-//NLM//DTD JATS (Z39.96) Journal Publishing DTD with MathML3 v1.3 20210610//EN', 'JATS-journalpublishing1-3-mathml3.dtd'),
    'articleauthoring': ('-//NLM//DTD JATS (Z39.96) Article Authoring DTD with MathML3 v1.3 20210610//EN', 'JATS-articleauthoring1-3-mathml3.dtd'),
}
BITS_PUBLIC = '-//NLM//DTD BITS Book Interchange DTD v2.1 20220202//EN'
BITS_SYSTEM = 'BITS-book2-1.dtd'
TEXT_INPUTS = {'docx': '.docx', 'odt': '.odt', 'latex': '.tex', 'markdown': '.md'}
KINDS = ('jats', 'book', 'part')


class ContentError(ValueError):
    """Something the editor can fix: shown to them as is."""


# ── Small helpers ────────────────────────────────────────

def _run(cmd, cwd, stdin=None):
    r = subprocess.run(cmd, input=stdin, capture_output=True, cwd=cwd, timeout=180)
    err = r.stderr.decode('utf-8', 'replace')
    if r.returncode != 0:
        raise ContentError(err.strip() or 'The conversion failed')
    return r.stdout, [w for w in err.splitlines() if w.strip()]


def parse(xml):
    """Parse XML without ever reading a DTD or expanding a declared entity."""
    text = xml.decode('utf-8', 'replace') if isinstance(xml, bytes) else xml
    text = text.lstrip('﻿')
    text = re.sub(r'^\s*<\?xml[^>]*\?>', '', text, count=1)
    text = re.sub(r'<!DOCTYPE[^>\[]*(\[.*?\])?\s*>', '', text, count=1, flags=re.S)
    try:
        return ET.fromstring(text)
    except ET.ParseError as e:
        raise ContentError(f'The XML is not well-formed: {e}')


def serialise(root):
    body = ET.tostring(root, encoding='unicode')
    if root.tag == 'article':
        public, system = JATS_DOCTYPES.get(root.get('_flavour') or 'archiving', JATS_DOCTYPES['archiving'])
        root.attrib.pop('_flavour', None)
        body = ET.tostring(root, encoding='unicode')
        name = 'article'
    else:
        public, system, name = BITS_PUBLIC, BITS_SYSTEM, root.tag
    return f'<?xml version="1.0" encoding="utf-8"?>\n<!DOCTYPE {name} PUBLIC "{public}" "{system}">\n{body}\n'


def _el(parent, tag, text=None, **attrs):
    e = ET.SubElement(parent, tag, {k.replace('_', '-'): str(v) for k, v in attrs.items() if v is not None})
    if text is not None:
        e.text = str(text)
    return e


def _norm(s):
    return re.sub(r'[\W_]+', ' ', unicodedata.normalize('NFKC', s or '')).strip().lower()


def _plain(node):
    out = []

    def walk(n):
        if isinstance(n, dict):
            t = n.get('t')
            if t == 'Str':
                out.append(n['c'])
            elif t in ('Space', 'SoftBreak', 'LineBreak'):
                out.append(' ')
            else:
                walk(n.get('c'))
        elif isinstance(n, list):
            for x in n:
                walk(x)
    walk(node)
    return ' '.join(''.join(out).split())


def _text_of(el):
    return ' '.join(''.join(el.itertext()).split()) if el is not None else ''


# ── Front matter from the record ─────────────────────────

def _contrib_group(people, id_prefix='', inline_aff=False):
    if not people:
        return None
    cg = ET.Element('contrib-group')
    affs = []
    for p in people:
        c = _el(cg, 'contrib', contrib_type=p.get('role') or 'author',
                corresp='yes' if p.get('corresponding') else None)
        if p.get('orcid'):
            _el(c, 'contrib-id', f"https://orcid.org/{p['orcid']}", contrib_id_type='orcid')
        name = _el(c, 'name')
        _el(name, 'surname', p.get('surname') or p.get('given') or 'Unknown')
        if p.get('given') and p.get('surname'):
            _el(name, 'given-names', p['given'])
        # Only the corresponding author's address goes into the published file.
        if inline_aff:
            if p.get('affiliation'):
                _el(_el(c, 'aff'), 'institution', p['affiliation'])
            if p.get('corresponding') and p.get('email'):
                _el(c, 'email', p['email'])
            continue
        if p.get('corresponding') and p.get('email'):
            _el(c, 'email', p['email'])
        if p.get('affiliation'):
            if p['affiliation'] not in affs:
                affs.append(p['affiliation'])
            _el(c, 'xref', ref_type='aff', rid=f'{id_prefix}aff{affs.index(p["affiliation"]) + 1}')
    for i, a in enumerate(affs, 1):
        aff = _el(cg, 'aff', id=f'{id_prefix}aff{i}')
        _el(aff, 'institution', a)
    return cg


def _permissions(parent, meta):
    cp, lic = meta.get('copyright') or {}, meta.get('license') or {}
    if not cp and not lic:
        return
    perm = _el(parent, 'permissions')
    if cp.get('statement'):
        _el(perm, 'copyright-statement', cp['statement'])
    if cp.get('year'):
        _el(perm, 'copyright-year', cp['year'])
    if cp.get('holder'):
        _el(perm, 'copyright-holder', cp['holder'])
    if lic:
        attrs = {'license-type': lic.get('type') or 'open-access'}
        if lic.get('link'):
            attrs[f'{{{XLINK}}}href'] = lic['link']
        el = ET.SubElement(perm, 'license', attrs)
        _el(el, 'license-p', lic.get('text') or '')


def _abstract_and_keywords(parent, meta):
    if meta.get('abstract'):
        ab = _el(parent, 'abstract')
        for para in [p.strip() for p in re.split(r'\n\s*\n', meta['abstract']) if p.strip()]:
            _el(ab, 'p', ' '.join(para.split()))
    if meta.get('keywords'):
        kg = _el(parent, 'kwd-group', kwd_group_type='author')
        for k in meta['keywords']:
            _el(kg, 'kwd', k)


def _pub_date(parent, meta):
    d = meta.get('pubDate')
    if not d or not re.match(r'^\d{4}(-\d{2}){0,2}$', d):
        return
    parts = d.split('-')
    pd = _el(parent, 'pub-date', publication_format='electronic', date_type='pub')
    if len(parts) > 2:
        _el(pd, 'day', parts[2])
    if len(parts) > 1:
        _el(pd, 'month', parts[1])
    _el(pd, 'year', parts[0])


def authoring_front(meta):
    """The Article Authoring tag set: article metadata only, as an author
    would write it (no journal, issue or identifiers)."""
    front = ET.Element('front')
    am = _el(front, 'article-meta')
    tg = _el(am, 'title-group')
    _el(tg, 'article-title', meta.get('title') or 'Untitled')
    if meta.get('subtitle'):
        _el(tg, 'subtitle', meta['subtitle'])
    cg = _contrib_group(meta.get('contributors'), inline_aff=True)
    if cg is not None:
        am.append(cg)
    _permissions(am, meta)
    _abstract_and_keywords(am, meta)
    return front


def jats_front(meta):
    front = ET.Element('front')
    j = meta.get('journal') or {}
    jm = _el(front, 'journal-meta')
    _el(jm, 'journal-id', j.get('id') or re.sub(r'[^a-z0-9]+', '-', (j.get('title') or 'journal').lower()).strip('-'),
        journal_id_type='publisher-id')
    if j.get('title'):
        _el(_el(jm, 'journal-title-group'), 'journal-title', j['title'])
    if j.get('issn'):
        _el(jm, 'issn', j['issn'], publication_format='print')
    if j.get('eissn'):
        _el(jm, 'issn', j['eissn'], publication_format='electronic')
    if meta.get('publisherName'):
        _el(_el(jm, 'publisher'), 'publisher-name', meta['publisherName'])

    am = _el(front, 'article-meta')
    if meta.get('doi'):
        _el(am, 'article-id', meta['doi'], pub_id_type='doi')
    tg = _el(am, 'title-group')
    _el(tg, 'article-title', meta.get('title') or 'Untitled')
    if meta.get('subtitle'):
        _el(tg, 'subtitle', meta['subtitle'])
    cg = _contrib_group(meta.get('contributors'))
    if cg is not None:
        am.append(cg)
    _pub_date(am, meta)
    iss = meta.get('issue') or {}
    if iss.get('volume') is not None:
        _el(am, 'volume', iss['volume'])
    if iss.get('number') is not None:
        _el(am, 'issue', iss['number'])
    _permissions(am, meta)
    _abstract_and_keywords(am, meta)
    return front


def book_meta(meta, tag='book-meta', id_prefix=''):
    bm = ET.Element(tag)
    if meta.get('doi'):
        _el(bm, 'book-id', meta['doi'], book_id_type='doi')
    tg = _el(bm, 'book-title-group')
    _el(tg, 'book-title', meta.get('title') or 'Untitled')
    if meta.get('subtitle'):
        _el(tg, 'subtitle', meta['subtitle'])
    cg = _contrib_group(meta.get('contributors'), id_prefix)
    if cg is not None:
        bm.append(cg)
    _pub_date(bm, meta)
    if meta.get('volumeNumber') is not None:
        _el(bm, 'book-volume-number', meta['volumeNumber'])
    for isbn in meta.get('isbn') or []:
        _el(bm, 'isbn', isbn)
    if meta.get('publisherName'):
        _el(_el(bm, 'publisher'), 'publisher-name', meta['publisherName'])
    if meta.get('edition'):
        _el(bm, 'edition', meta['edition'])
    _permissions(bm, meta)
    _abstract_and_keywords(bm, meta)
    return bm


def part_meta(meta):
    pm = ET.Element('book-part-meta')
    if meta.get('doi'):
        _el(pm, 'book-part-id', meta['doi'], book_part_id_type='doi')
    tg = _el(pm, 'title-group')
    _el(tg, 'title', meta.get('title') or 'Untitled')
    if meta.get('subtitle'):
        _el(tg, 'subtitle', meta['subtitle'])
    cg = _contrib_group(meta.get('contributors'))
    if cg is not None:
        pm.append(cg)
    _permissions(pm, meta)
    _abstract_and_keywords(pm, meta)
    return pm


# ── Reading the body ─────────────────────────────────────

def strip_front_matter(blocks, title, abstract):
    """Drop the title, names and abstract an author typed at the top of the
    file: they come from the record. Only when the title is recognised, and
    never the whole document."""
    notes = []
    nt = _norm(title)
    first_h = next((i for i, b in enumerate(blocks) if b.get('t') == 'Header'), len(blocks))
    if nt and first_h < len(blocks) and any(_norm(_plain(b)) == nt for b in blocks[:min(first_h, 5)]):
        notes.append(f'Removed {first_h} paragraph(s) above the first heading (title, names, affiliations): the front matter comes from the PubFlow record.')
        blocks = blocks[first_h:]
    if blocks and blocks[0].get('t') == 'Header' and nt and _norm(_plain(blocks[0]['c'][2])) == nt:
        notes.append('Removed a heading that repeats the title.')
        blocks = blocks[1:]
    if len(blocks) > 1 and abstract and blocks[0].get('t') == 'Header' and _norm(_plain(blocks[0]['c'][2])) in ('abstract', 'summary'):
        level = blocks[0]['c'][0]
        end = next((i for i, b in enumerate(blocks[1:], 1) if b.get('t') == 'Header' and b['c'][0] <= level), len(blocks))
        if end < len(blocks):
            notes.append('Removed the abstract from the body: it comes from the PubFlow record.')
            blocks = blocks[end:]
    return blocks, notes


def _collect_media(tmp, skip):
    media = {}
    for dirpath, _, files in os.walk(tmp):
        for f in files:
            full = os.path.join(dirpath, f)
            if full in skip or f.startswith('pubflow-'):
                continue
            rel = os.path.relpath(full, tmp).replace(os.sep, '/')
            with open(full, 'rb') as fh:
                media[rel] = fh.read()
    return media


def text_to_article(content, input_format, tmp, title='', abstract='', strip=True, writer='jats_archiving'):
    """Word, ODT, LaTeX or Markdown → a JATS <article> holding only the body
    and back, plus the images found in the file."""
    inp = os.path.join(tmp, 'pubflow-input' + TEXT_INPUTS[input_format])
    with open(inp, 'wb') as fh:
        fh.write(content)
    out, warnings = _run(safety.read_command(inp, input_format), tmp)
    ast = json.loads(out)
    ast['meta'] = {}
    warnings += safety.clean(ast, fetching=False)
    notes = []
    if strip:
        ast['blocks'], notes = strip_front_matter(ast['blocks'], title, abstract)
    if not any(b.get('t') != 'Null' for b in ast['blocks']):
        raise ContentError('The manuscript is empty: there is no text to build the master from.')
    xml, w2 = _run(['pandoc', '-f', 'json', '-t', writer, '-s'], tmp, stdin=json.dumps(ast).encode())
    art = parse(xml)
    for g in art.iter():
        href = g.get(f'{{{XLINK}}}href')
        if href and href.startswith('./'):
            g.set(f'{{{XLINK}}}href', href[2:])
    media = _collect_media(tmp, {inp})
    return art, media, notes, warnings + w2


def _byline(people_el):
    names = []
    for c in people_el.findall('contrib') if people_el is not None else []:
        given, surname = _text_of(c.find('name/given-names')), _text_of(c.find('name/surname'))
        names.append(' '.join(x for x in (given, surname) if x) or _text_of(c.find('collab')))
    return ', '.join(n for n in names if n)


def _copy_into(dst, src):
    if src is None:
        return
    dst.text = src.text
    for c in list(src):
        dst.append(c)


def bits_to_article(root, bylines=True):
    """A BITS book or fragment as one JATS article: each part a top-level
    section. What pandoc reads to make outputs and the editing copy."""
    art = ET.Element('article', {'dtd-version': '1.3', 'article-type': 'book'})
    front = _el(art, 'front')
    am = _el(front, 'article-meta')
    body = _el(art, 'body')
    back = ET.Element('back')
    if root.tag == 'book-part-wrapper':
        part = root.find('book-part')
        if part is None:
            raise ContentError('The fragment has no <book-part>.')
        meta_el = part.find('book-part-meta')
        title = meta_el.find('title-group/title') if meta_el is not None else None
    else:
        meta_el = root.find('book-meta')
        title = meta_el.find('book-title-group/book-title') if meta_el is not None else None
    at = _el(_el(am, 'title-group'), 'article-title')
    _copy_into(at, title)
    for tag in ('contrib-group', 'abstract', 'kwd-group'):
        el = meta_el.find(tag) if meta_el is not None else None
        if el is not None:
            am.append(el)

    def add_part(bp, into):
        sec = _el(into, 'sec', id=bp.get('id'))
        st = _el(sec, 'title')
        _copy_into(st, bp.find('book-part-meta/title-group/title'))
        if bylines:
            line = _byline(bp.find('book-part-meta/contrib-group'))
            if line:
                _el(_el(sec, 'p'), 'italic', line)
        for c in list(bp.find('body') if bp.find('body') is not None else []):
            if c.tag == 'book-part':
                add_part(c, sec)
            else:
                sec.append(c)
        for c in list(bp.find('back') if bp.find('back') is not None else []):
            back.append(c)

    if root.tag == 'book-part-wrapper':
        part = root.find('book-part')
        for c in list(part.find('body') if part.find('body') is not None else []):
            add_part(c, body) if c.tag == 'book-part' else body.append(c)
        for c in list(part.find('back') if part.find('back') is not None else []):
            back.append(c)
    else:
        for fmp in list(root.find('front-matter') if root.find('front-matter') is not None else []):
            nb = fmp.find('named-book-part-body')
            for c in list(nb if nb is not None else []):
                body.append(c)
        for bp in root.findall('book-body/book-part'):
            add_part(bp, body)
        for c in list(root.find('book-back') if root.find('book-back') is not None else []):
            back.append(c)
    if len(back):
        art.append(back)
    return art


def _book_parts(art, part_type):
    """An article's body split at its top-level sections into book parts;
    whatever comes before the first section is front matter."""
    lead, parts = [], []
    for c in list(art.find('body') if art.find('body') is not None else []):
        if c.tag == 'sec':
            bp = ET.Element('book-part', {'book-part-type': part_type, 'id': c.get('id') or f'part{len(parts) + 1}'})
            pm = _el(bp, 'book-part-meta')
            t = _el(_el(pm, 'title-group'), 'title')
            _copy_into(t, c.find('title'))
            b = _el(bp, 'body')
            for x in list(c):
                if x.tag != 'title':
                    b.append(x)
            parts.append(bp)
        elif not parts:
            lead.append(c)
        else:
            parts[-1].find('body').append(c)
    return lead, parts


# ── Building masters ─────────────────────────────────────

def make_jats(meta, art, flavour='archiving'):
    root = ET.Element('article', {
        'dtd-version': '1.3', 'article-type': meta.get('articleType') or 'research-article',
        'xml:lang': meta.get('language') or 'en', '_flavour': flavour,
    })
    root.append(authoring_front(meta) if flavour == 'articleauthoring' else jats_front(meta))
    body = art.find('body')
    root.append(body if body is not None else ET.Element('body'))
    back = art.find('back')
    if back is not None and len(back):
        root.append(back)
    return root


def make_book(meta, art):
    root = ET.Element('book', {'dtd-version': '2.1', 'book-type': meta.get('bookType') or 'monograph', 'xml:lang': meta.get('language') or 'en'})
    root.append(book_meta(meta))
    _collection(root, meta)
    lead, parts = _book_parts(art, 'chapter')
    if not parts:
        # No headings at all: the whole text is one chapter.
        bp = ET.Element('book-part', {'book-part-type': 'chapter', 'id': 'part1'})
        _el(_el(bp, 'book-part-meta'), 'title-group').append(ET.Element('title'))
        bp.find('book-part-meta/title-group/title').text = meta.get('title') or 'Untitled'
        b = _el(bp, 'body')
        for c in lead:
            b.append(c)
        parts, lead = [bp], []
    if lead:
        fmp = _el(_el(root, 'front-matter'), 'front-matter-part')
        nb = _el(fmp, 'named-book-part-body')
        for c in lead:
            nb.append(c)
    bb = _el(root, 'book-body')
    for bp in parts:
        bb.append(bp)
    back = art.find('back')
    if back is not None and len(back):
        bk = _el(root, 'book-back')
        for c in list(back):
            bk.append(c)
    return root


def make_part(meta, art):
    root = ET.Element('book-part-wrapper', {'dtd-version': '2.1', 'xml:lang': meta.get('language') or 'en'})
    # The book's people get their own ids: the part has an aff1 too.
    root.append(book_meta(meta.get('book') or {'title': 'Untitled'}, id_prefix='book-'))
    bp = _el(root, 'book-part', book_part_type=meta.get('partType') or 'chapter', id='part')
    bp.append(part_meta(meta))
    body = art.find('body')
    bp.append(body if body is not None else ET.Element('body'))
    back = art.find('back')
    if back is not None and len(back):
        bp.append(back)
    return root


def _prefix_ids(el, prefix):
    for e in el.iter():
        if e.get('id'):
            e.set('id', prefix + e.get('id'))
        if e.get('rid'):
            e.set('rid', ' '.join(prefix + r for r in e.get('rid').split()))


def _prefix_hrefs(el, folder):
    """Each part's images under its own folder: every chapter has a
    media/image1.png of its own."""
    key = f'{{{XLINK}}}href'
    for e in el.iter():
        if e.tag in ('graphic', 'inline-graphic', 'media') and e.get(key):
            h = e.get(key)
            if not re.match(r'^([a-z][a-z0-9+.-]*:|/|#)', h, re.I):
                e.set(key, folder + h)


def _collection(root, meta):
    """A volume of a multi-volume set names its set."""
    c = meta.get('collection')
    if not c or not c.get('title'):
        return
    cm = ET.Element('collection-meta')
    _el(_el(cm, 'title-group'), 'title', c['title'])
    if c.get('volume') is not None:
        _el(_el(cm, 'volume-in-collection'), 'volume-number', c['volume'])
    root.insert(0, cm)  # before <book-meta>, as BITS orders them


def assemble(meta, parts, intro=None):
    """An edited volume or reference work: the book's own document (if any)
    first, then each chapter's or entry's fragment, in reading order. The
    book's own images move under i/, part n's under pn/."""
    root = ET.Element('book', {'dtd-version': '2.1', 'book-type': meta.get('bookType') or 'edited-volume', 'xml:lang': meta.get('language') or 'en'})
    root.append(book_meta(meta))
    _collection(root, meta)
    lead_parts = []
    if intro:
        ir = parse(intro)
        if ir.tag != 'book':
            raise ContentError("The book's own master is not a BITS book.")
        _prefix_ids(ir, 'i-')
        _prefix_hrefs(ir, 'i/')
        fm = ir.find('front-matter')
        if fm is not None:
            root.append(fm)
        lead_parts = ir.findall('book-body/book-part')
    bb = _el(root, 'book-body')
    for bp in lead_parts:
        bb.append(bp)
    for i, x in enumerate(parts, 1):
        r = parse(x)
        bp = r.find('book-part') if r.tag == 'book-part-wrapper' else None
        if bp is None:
            raise ContentError(f'Part {i} is not a BITS fragment.')
        _prefix_ids(bp, f'p{i}-')
        _prefix_hrefs(bp, f'p{i}/')
        bb.append(bp)
    if not len(bb):
        raise ContentError('There are no chapters to assemble.')
    return root


# ── Figures (F0) ─────────────────────────────────────────
# Pandoc reads a Word figure as a bare <graphic> with its caption as the
# next ordinary paragraph ("Figure 1. Rainfall…"), the caption repeated as
# alt text. The master holds proper figures instead: <fig> with a label, a
# caption and the image, so the approved artwork and the caption and alt
# text kept in PubFlow can be put in place by number.

# A caption has punctuation after the number ("Figure 2." / "Figure 2:");
# "Figure 2 shows that…" opens a sentence of the text instead.
FIG_PREFIX = re.compile(r'^\s*(fig(?:ure)?\.?)\s*(\d{1,3})(?![\d.]\d)\s*(?:[.:|–—-]\s*|$)', re.I)
FIG_PARENTS = ('body', 'sec', 'back', 'app', 'boxed-text', 'book-part', 'body-matter', 'named-book-part-body')
MIME = {'.png': ('image', 'png'), '.jpg': ('image', 'jpeg'), '.jpeg': ('image', 'jpeg'), '.pdf': ('application', 'pdf')}


def _caption_number(p):
    """(number, strip) if the paragraph starts "Figure N" / "Fig. N";
    strip() removes that prefix, keeping the caption's own markup."""
    if p is None or p.tag != 'p':
        return None
    if p.text and p.text.strip():
        m = FIG_PREFIX.match(p.text)
        if not m:
            return None
        def strip():
            p.text = p.text[m.end():]
        return int(m.group(2)), strip
    first = p[0] if len(p) else None
    # "<bold>Figure 1.</bold> Rainfall…": the label in its own markup.
    if first is not None and first.tag in ('bold', 'italic') and first.text:
        m = FIG_PREFIX.match(first.text)
        if not m:
            return None
        def strip():
            rest = first.text[m.end():]
            if rest.strip():
                first.text = rest
            else:
                p.text = (first.tail or '').lstrip()
                p.remove(first)
        return int(m.group(2)), strip
    return None


def structure_figures(root):
    """Turn each bare graphic with a "Figure N" caption beside it into a
    labelled <fig>, and label <fig>s whose caption starts "Figure N"."""
    ids = {e.get('id') for e in root.iter() if e.get('id')}
    for parent in list(root.iter()):
        if parent.tag not in FIG_PARENTS:
            continue
        for g in [c for c in list(parent) if c.tag == 'graphic']:
            kids = list(parent)
            i = kids.index(g)
            found = None
            for p in ([kids[i + 1]] if i + 1 < len(kids) else []) + ([kids[i - 1]] if i > 0 else []):
                hit = _caption_number(p)
                if hit:
                    found = (p, *hit)
                    break
            if not found:
                continue
            p, number, strip = found
            caption_text = _text_of(p)
            strip()
            fig_id = f'fig-{number}'
            while fig_id in ids:
                fig_id += '-x'
            ids.add(fig_id)
            fig = ET.Element('fig', {'id': fig_id})
            _el(fig, 'label', f'Figure {number}')
            cap = _el(fig, 'caption')
            p.tail = None
            cap.append(p)
            # Pandoc's alt text is the caption again: not a description.
            alt = g.find('alt-text')
            if alt is not None and _norm(_text_of(alt)) == _norm(caption_text):
                g.remove(alt)
            parent.remove(p)
            i = list(parent).index(g)
            parent.remove(g)
            g.tail, fig.tail = None, '\n'
            fig.append(g)
            parent.insert(i, fig)
    for fig in root.iter('fig'):
        if fig.find('label') is not None:
            continue
        cap = fig.find('caption')
        hit = _caption_number(cap.find('p') if cap is not None else None)
        if hit:
            number, strip = hit
            strip()
            label = ET.Element('label')
            label.text = f'Figure {number}'
            fig.insert(0, label)
    return root


def figure_number(fig):
    label = fig.find('label')
    m = FIG_PREFIX.match(_text_of(label)) if label is not None else None
    return int(m.group(2)) if m else None


def apply_figures(root, figures):
    """Put PubFlow's approved artwork in place: [{number, label, href,
    caption, altText, filename}]. Returns notes for the editor."""
    notes = []
    if not figures:
        return notes
    by_number = {}
    for fig in root.iter('fig'):
        n = figure_number(fig)
        if n is not None:
            by_number.setdefault(n, fig)
    placed = []
    for f in figures:
        number, label = f.get('number'), f.get('label') or f'Figure {f.get("number")}'
        fig = by_number.get(number)
        if fig is None:
            notes.append(f'{label} ({f.get("filename")}) matches no figure in the text, so it is not placed.')
            continue
        href = str(f['href'])
        g = fig.find('graphic')
        if g is None:
            g = _el(fig, 'graphic')
        mimetype, subtype = MIME.get(os.path.splitext(href)[1].lower(), ('image', 'png'))
        g.set(f'{{{XLINK}}}href', href)
        g.set('mimetype', mimetype)
        g.set('mime-subtype', subtype)
        for alt in g.findall('alt-text'):
            g.remove(alt)
        if f.get('altText'):
            alt = ET.Element('alt-text')
            alt.text = str(f['altText'])
            g.insert(0, alt)
        if f.get('caption'):
            for old in fig.findall('caption'):
                fig.remove(old)
            cap = ET.Element('caption')
            _el(cap, 'p', str(f['caption']))
            lab = fig.find('label')
            fig.insert(list(fig).index(lab) + 1 if lab is not None else 0, cap)
        placed.append(label)
    if placed:
        notes.append('Approved artwork placed: ' + ', '.join(placed) + '.')
    missing = sorted(n for n in by_number if n not in {f.get('number') for f in figures})
    if missing:
        notes.append('No approved artwork for ' + ', '.join(f'Figure {n}' for n in missing) + ': the manuscript’s image is used.')
    return notes


def fold_figure_labels(root):
    """For outputs made through pandoc (HTML, EPUB, the Word editing copy):
    pandoc's JATS reader drops <label>, so "Figure 1." goes into the
    caption. LaTeX numbers its figures itself and is not given this."""
    for fig in root.iter('fig'):
        label = fig.find('label')
        if label is None:
            continue
        text = _text_of(label)
        fig.remove(label)
        cap = fig.find('caption')
        if cap is None:
            cap = ET.Element('caption')
            fig.insert(0, cap)
        p = cap.find('p')
        if p is None:
            p = _el(cap, 'p')
        b = ET.Element('bold')
        b.text = text + '.'
        b.tail = ' ' + (p.text or '')
        p.text = None
        p.insert(0, b)
    return root


def build(kind, meta, input_format, content, tmp, flavour='archiving', figures=None):
    """Any input → the master of the given kind. Returns (root, media, notes, warnings)."""
    if kind not in KINDS:
        raise ContentError(f'Unknown master kind: {kind}')
    if flavour not in JATS_DOCTYPES:
        raise ContentError(f'Unknown JATS flavour: {flavour}')
    media, notes, warnings = {}, [], []
    # Article Authoring writes its body differently (footnotes in the text).
    writer = 'jats_articleauthoring' if kind == 'jats' and flavour == 'articleauthoring' else 'jats_archiving'
    if input_format in TEXT_INPUTS:
        art, media, notes, warnings = text_to_article(content, input_format, tmp, meta.get('title', ''), meta.get('abstract', ''), writer=writer)
    elif input_format == 'xml':
        root = parse(content)
        if root.tag == 'article':
            art = root
        elif root.tag in ('book', 'book-part-wrapper'):
            art = bits_to_article(root, bylines=False)
        else:
            raise ContentError(f'<{root.tag}> is neither a JATS article nor a BITS book or fragment.')
        notes.append('Front matter taken from the PubFlow record; the body and back from the file.')
        if writer != 'jats_archiving':
            art = _rewrite_body(art, writer, tmp)
    else:
        raise ContentError(f'{input_format} files cannot become a master; use Word, ODT, LaTeX, Markdown or XML.')
    structure_figures(art)
    root = make_jats(meta, art, flavour) if kind == 'jats' else make_book(meta, art) if kind == 'book' else make_part(meta, art)
    notes += apply_figures(root, figures or [])
    problems = check_ids(root)
    if problems:
        notes += problems
    return root, media, notes, warnings


def _rewrite_body(art, writer, tmp):
    """Put a body written for one tag set into another, through pandoc."""
    front = art.find('front')
    if front is not None:
        art.remove(front)
    src = os.path.join(tmp, 'pubflow-body.xml')
    with open(src, 'w', encoding='utf-8') as fh:
        fh.write(ET.tostring(art, encoding='unicode'))
    out, _ = _run(safety.read_command(src, 'jats', extract_media=False), tmp)
    ast = json.loads(out)
    ast['meta'] = {}
    safety.clean(ast, fetching=False)
    xml, _ = _run(['pandoc', '-f', 'json', '-t', writer, '-s'], tmp, stdin=json.dumps(ast).encode())
    return parse(xml)


def check_ids(root):
    ids, problems = {}, []
    for e in root.iter():
        i = e.get('id')
        if i:
            ids[i] = ids.get(i, 0) + 1
    for i, n in ids.items():
        if n > 1:
            problems.append(f'The id "{i}" is used {n} times.')
    for e in root.iter():
        for r in (e.get('rid') or '').split():
            if r not in ids:
                problems.append(f'A cross-reference points to "{r}", which does not exist.')
    return problems


def as_article(xml):
    """Any master as a JATS article, ready for pandoc."""
    root = parse(xml)
    if root.tag == 'article':
        return root
    if root.tag in ('book', 'book-part-wrapper'):
        return bits_to_article(root)
    raise ContentError(f'<{root.tag}> is not a master.')


def editing_copy(xml, tmp):
    """The master's body as a Word file to edit: no front matter (that is
    edited in PubFlow), one Heading 1 per chapter for books."""
    root = parse(xml)
    art = root if root.tag == 'article' else bits_to_article(root, bylines=False)
    front = art.find('front')
    if front is not None:
        art.remove(front)
    # "Figure 1." stays in the caption, so the edited file comes back as figures.
    fold_figure_labels(art)
    src = os.path.join(tmp, 'pubflow-master.xml')
    with open(src, 'w', encoding='utf-8') as fh:
        fh.write(ET.tostring(art, encoding='unicode'))
    out, _ = _run(safety.read_command(src, 'jats', extract_media=False), tmp)
    ast = json.loads(out)
    ast['meta'] = {}
    safety.clean(ast, fetching=True)
    safety.sanitize_svg_files(tmp, [os.path.relpath(os.path.join(d, f), tmp).replace(os.sep, '/')
                                    for d, _, fs in os.walk(tmp) for f in fs])
    dst = os.path.join(tmp, 'pubflow-edit.docx')
    _run(['pandoc', '-f', 'json', '-t', 'docx', '-o', dst], tmp, stdin=json.dumps(ast).encode())
    with open(dst, 'rb') as fh:
        return fh.read()
