"""Keeping every conversion inside its own job (W20).

A manuscript is untrusted. Left alone, Pandoc follows what it says: an image
at /etc/passwd or at another job's folder is read and embedded in the Word,
EPUB or HTML output; an image at http://minio:9000/... is fetched from inside
the network; raw HTML, ``onclick`` attributes and ``javascript:`` links reach
the HTML that readers open. So every conversion runs in two steps:

1. Read with ``--sandbox``: the reader may open the input file and nothing
   else, and fetches nothing (images inside a .docx or .odt still come out,
   through ``--extract-media``).
2. Clean the document (``clean``), then write it. The writer only ever sees
   image paths inside the job's own folder, inline image data, or, for
   writers that would download it, no web address at all.

SVG images are sanitised wherever they are written into an output, since
an HTML output can carry them inline.
"""
import base64
import os
import re
import xml.etree.ElementTree as ET

# Input formats a conversion may read. Others are refused: several Pandoc
# readers (reStructuredText, Org, Typst...) can pull in other files.
READ_FORMATS = {'docx', 'odt', 'latex', 'markdown', 'html', 'jats'}

# Writers that load the images a document names (to embed them); HTML
# does too when its resources are embedded.
FETCHING_WRITERS = {'docx', 'odt', 'epub', 'epub2', 'epub3', 'pptx'}

SAFE_LINK_SCHEMES = {'http', 'https', 'mailto', 'ftp', 'tel', 'doi'}
SAFE_IMAGE_TYPES = {'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/bmp', 'image/tiff'}
SVG_TYPE = 'image/svg+xml'

_SCHEME = re.compile(r'^([a-zA-Z][a-zA-Z0-9+.-]*):')
_CONTROL = re.compile(r'[\x00-\x20\x7f]')


def read_command(inp, fmt, extract_media=True):
    """The sandboxed reading step: the input as Pandoc's JSON document."""
    if fmt not in READ_FORMATS:
        raise ValueError(f'Unsupported input format: {fmt}')
    cmd = ['pandoc', '--sandbox', inp, '-f', fmt, '-t', 'json']
    if extract_media:
        cmd.append('--extract-media=.')
    return cmd


def _scheme(url):
    m = _SCHEME.match(_CONTROL.sub('', url or ''))
    return m.group(1).lower() if m else None


def safe_link(url):
    """A link target a reader can follow safely: no javascript:, data: or
    other schemes that run in the browser."""
    s = _scheme(url)
    return s is None or s in SAFE_LINK_SCHEMES


def local_path(src):
    """The image path relative to the job folder, or None when it points
    outside it (absolute, drive letter, ``..``, a URL)."""
    p = (src or '').strip().replace('\\', '/')
    if p.startswith('./'):
        p = p[2:]
    if not p or p.startswith('/') or _scheme(p) or re.match(r'^[A-Za-z]:', p):
        return None
    if any(part in ('..', '') for part in p.split('/')) or '\x00' in p:
        return None
    return p


# ── SVG ─────────────────────────────────────────────────

SVG_NS = 'http://www.w3.org/2000/svg'
XLINK_NS = 'http://www.w3.org/1999/xlink'
ET.register_namespace('', SVG_NS)
ET.register_namespace('xlink', XLINK_NS)

_SVG_DROP = {'script', 'foreignobject', 'iframe', 'embed', 'object', 'audio', 'video',
             'handler', 'listener', 'animate', 'set', 'animatemotion', 'animatetransform',
             'animatecolor', 'discard'}
_CSS_URL = re.compile(r'url\(\s*([\'"]?)\s*(?!#)[^)]*\)', re.I)
_CSS_BAD = re.compile(r'@import|expression\s*\(|behaviou?r\s*:|-moz-binding', re.I)


def _local(tag):
    return tag.rsplit('}', 1)[-1].lower() if isinstance(tag, str) else ''


def _clean_css(css):
    css = _CSS_BAD.sub('', css)
    return _CSS_URL.sub('none', css)


def sanitize_svg(data):
    """The SVG without scripts, event handlers, embedded documents,
    animations or references outside itself; None when it isn't SVG."""
    text = data.decode('utf-8', 'replace') if isinstance(data, bytes) else data
    text = text.lstrip('﻿')
    text = re.sub(r'<\?xml[^>]*\?>', '', text, count=1)
    # No DTD, so no entities to expand (and no external ones to fetch).
    text = re.sub(r'<!DOCTYPE[^>\[]*(\[.*?\])?\s*>', '', text, count=1, flags=re.S)
    if '<!ENTITY' in text or '<!DOCTYPE' in text:
        return None
    try:
        root = ET.fromstring(text)
    except ET.ParseError:
        return None
    if _local(root.tag) != 'svg':
        return None

    def walk(el):
        for child in list(el):
            if _local(child.tag) in _SVG_DROP:
                el.remove(child)
            else:
                walk(child)
        for name in list(el.attrib):
            local = _local(name)
            value = el.attrib[name]
            if local.startswith('on'):
                del el.attrib[name]
            elif local in ('href', 'src'):
                v = _CONTROL.sub('', value)
                ok = v.startswith('#') or any(v.lower().startswith(f'data:{t}') for t in SAFE_IMAGE_TYPES)
                if not ok:
                    del el.attrib[name]
            elif local == 'style':
                el.attrib[name] = _clean_css(value)
        if _local(el.tag) == 'style' and el.text:
            el.text = _clean_css(el.text)

    walk(root)
    # Registered here, not only at import: the namespace map is global and
    # other modules register their own prefixes.
    ET.register_namespace('', SVG_NS)
    ET.register_namespace('xlink', XLINK_NS)
    return ET.tostring(root, encoding='utf-8')


def sanitize_svg_files(folder, paths):
    """Sanitise the SVG files among ``paths`` (relative to ``folder``) in
    place; returns the ones that had to be removed."""
    removed = []
    for rel in paths:
        if not rel.lower().endswith('.svg'):
            continue
        full = os.path.join(folder, rel)
        with open(full, 'rb') as fh:
            clean = sanitize_svg(fh.read())
        if clean is None:
            os.remove(full)
            removed.append(rel)
        else:
            with open(full, 'wb') as fh:
                fh.write(clean)
    return removed


# ── The document ─────────────────────────────────────────

def _is_attr(x):
    return (isinstance(x, list) and len(x) == 3 and isinstance(x[0], str)
            and isinstance(x[1], list) and all(isinstance(c, str) for c in x[1])
            and isinstance(x[2], list) and all(isinstance(kv, list) and len(kv) == 2 for kv in x[2]))


def _clean_attr(attr):
    def ok(k, v):
        k = str(k).lower()
        if k.startswith('on') or k == 'srcdoc':
            return False
        return not (k in ('href', 'src', 'action', 'formaction', 'xlink:href') and not safe_link(str(v)))
    attr[2] = [[k, v] for k, v in attr[2] if ok(k, v)]


def _data_image(src):
    """A data: image kept as is, an SVG one sanitised, anything else None."""
    head, _, payload = src.partition(',')
    mime = head[5:].split(';')[0].strip().lower()
    if mime in SAFE_IMAGE_TYPES:
        return src
    if mime == SVG_TYPE:
        try:
            raw = base64.b64decode(payload) if ';base64' in head.lower() else payload.encode()
        except (ValueError, TypeError):
            return None
        clean = sanitize_svg(raw)
        return None if clean is None else f'data:{SVG_TYPE};base64,' + base64.b64encode(clean).decode()
    return None


def fetches(writer, embed=False):
    return writer in FETCHING_WRITERS or (embed and writer.startswith('html'))


def clean(ast, fetching, keep_raw=()):
    """Clean a Pandoc JSON document in place; returns the warnings to pass
    on. ``fetching``: the writer will load the images (see ``fetches``).
    ``keep_raw``: raw formats to keep (LaTeX for a LaTeX output, which the
    LaTeX service compiles in its own sandbox)."""
    warnings = []
    keep = {k.lower() for k in keep_raw}
    drop = object()  # JSON null is a value (an empty short caption), so not None

    def inline_text(inlines):
        return inlines if inlines else [{'t': 'Str', 'c': '[image]'}]

    def image(node):
        attr, alt, (src, title) = node['c']
        s = _CONTROL.sub('', src or '')
        if s.lower().startswith('data:'):
            kept = _data_image(s)
            if kept:
                node['c'][2][0] = kept
                return node
            warnings.append('An embedded image of an unsupported type was left out.')
            return {'t': 'Span', 'c': [['', [], []], inline_text(alt)]}
        if _scheme(s) in ('http', 'https'):
            if not fetching:
                return node
            warnings.append(f'The image at {s} was not downloaded; it is a link instead.')
            return {'t': 'Link', 'c': [['', [], []], inline_text(alt), [s, title]]}
        rel = local_path(s)
        if rel is None:
            warnings.append(f'The image "{src}" points outside the document and was left out.')
            return {'t': 'Span', 'c': [['', [], []], inline_text(alt)]}
        node['c'][2][0] = rel
        return node

    def walk(x):
        if isinstance(x, list):
            if _is_attr(x):
                _clean_attr(x)
                return x
            out = []
            for item in x:
                r = walk(item)
                if r is not drop:
                    out.append(r)
            return out
        if isinstance(x, dict):
            t = x.get('t')
            if t in ('RawInline', 'RawBlock'):
                fmt = str(x['c'][0]).lower()
                return x if fmt in keep else drop
            if t is None:  # a metadata map's fields
                for k in list(x):
                    x[k] = walk(x[k])
                return x
            if 'c' in x:
                x['c'] = walk(x['c'])
            if t == 'Image':
                return image(x)
            if t == 'Link':
                target = x['c'][2]
                if not safe_link(target[0]):
                    warnings.append(f'A link to "{target[0][:60]}" was removed.')
                    target[0] = ''
            return x
        return x

    ast['blocks'] = walk(ast.get('blocks', []))
    meta = ast.get('meta') or {}
    ast['meta'] = {k: walk(v) for k, v in meta.items()}
    return warnings


def to_meta(value):
    """A plain value as Pandoc metadata, taken literally (never parsed as
    Markdown, so a title cannot carry raw HTML)."""
    if isinstance(value, dict):
        return {'t': 'MetaMap', 'c': {str(k): to_meta(v) for k, v in value.items()}}
    if isinstance(value, list):
        return {'t': 'MetaList', 'c': [to_meta(v) for v in value]}
    if isinstance(value, bool):
        return {'t': 'MetaBool', 'c': value}
    return {'t': 'MetaString', 'c': '' if value is None else str(value)}
