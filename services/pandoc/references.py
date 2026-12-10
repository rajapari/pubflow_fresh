"""Formats references in a journal's style: CSL JSON in, one entry each out."""
import json
import os
import re
import subprocess
import tempfile
import xml.etree.ElementTree as ET
from html.parser import HTMLParser

CSL_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'csl')
CSL = '{http://purl.org/net/xbiblio/csl}'
STYLE_NAME = re.compile(r'^[a-z0-9-]{1,80}$')

# Set on the whole style, these apply to every <names>. Pandoc only reads
# them on <name> itself, and without them prints "A Smith" for "Smith A".
NAME_OPTIONS = {
    'and': 'and', 'delimiter-precedes-et-al': 'delimiter-precedes-et-al',
    'delimiter-precedes-last': 'delimiter-precedes-last', 'et-al-min': 'et-al-min',
    'et-al-use-first': 'et-al-use-first', 'et-al-use-last': 'et-al-use-last',
    'initialize': 'initialize', 'initialize-with': 'initialize-with',
    'name-as-sort-order': 'name-as-sort-order', 'sort-separator': 'sort-separator',
    'name-form': 'form', 'name-delimiter': 'delimiter',
}


def styles():
    return sorted(f[:-4] for f in os.listdir(CSL_DIR) if f.endswith('.csl'))


def _prepared(path):
    ET.register_namespace('', CSL[1:-1])
    tree = ET.parse(path)
    root = tree.getroot()
    attrs = {**root.attrib, **(root.find(f'{CSL}bibliography').attrib)}
    options = {to: attrs[k] for k, to in NAME_OPTIONS.items() if k in attrs}

    def walk(el):
        for child in el:
            if child.tag == f'{CSL}substitute':  # takes the name options of its <names>
                continue
            if child.tag == f'{CSL}names':
                name = child.find(f'{CSL}name')
                if name is None:
                    name = ET.Element(f'{CSL}name')
                    child.insert(0, name)
                for k, v in options.items():
                    name.attrib.setdefault(k, v)
            walk(child)
    walk(root)
    return ET.tostring(root, encoding='unicode')


class _Entries(HTMLParser):
    """Pandoc's HTML, as plain runs of text: [{text, italic?, bold?, sup?}]."""
    STYLE = {'em': 'italic', 'i': 'italic', 'strong': 'bold', 'b': 'bold', 'sup': 'sup', 'sub': 'sub'}

    def __init__(self):
        super().__init__()
        self.entries, self.entry, self.depth, self.on, self.in_number = [], None, 0, [], False

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        if tag == 'div':
            if (a.get('id') or '').startswith('ref-'):
                self.entry = {'id': a['id'][4:], 'runs': [], 'numbered': False}
                self.entries.append(self.entry)
                self.depth = 1
            elif self.entry is not None:
                self.depth += 1
                if a.get('class') == 'csl-left-margin':  # the style's own "1. "
                    self.in_number, self.entry['numbered'] = True, True
        elif tag in self.STYLE:
            self.on.append(self.STYLE[tag])

    def handle_endtag(self, tag):
        if tag == 'div' and self.entry is not None:
            self.in_number = False
            self.depth -= 1
            if self.depth == 0:
                self.entry = None
        elif self.on and self.STYLE.get(tag) == self.on[-1]:
            self.on.pop()

    def handle_data(self, data):
        if self.entry is None or self.in_number:
            return
        text = re.sub(r'\s+', ' ', data)
        runs = self.entry['runs']
        if text == ' ' and not runs:
            return
        runs.append({'text': text, **{k: True for k in self.on}})


def format_references(style, items):
    """Entries in the order the style puts them. Raises ValueError for an
    unknown style."""
    if not STYLE_NAME.match(style or '') or style not in styles():
        raise ValueError(f'Unknown reference style: {style}')
    with tempfile.TemporaryDirectory() as tmp:
        def write(name, text):
            p = os.path.join(tmp, name)
            with open(p, 'w', encoding='utf-8') as fh:
                fh.write(text)
            return p
        doc = write('doc.md', '---\nnocite: "@*"\nlang: en\n---\n')
        refs = write('refs.json', json.dumps(items))
        csl = write('style.csl', _prepared(os.path.join(CSL_DIR, f'{style}.csl')))
        r = subprocess.run(
            ['pandoc', doc, '--citeproc', '--bibliography', refs, '--csl', csl, '-t', 'html', '--wrap=none'],
            capture_output=True, text=True, encoding='utf-8', timeout=100, cwd=tmp)
        if r.returncode != 0:
            raise RuntimeError(r.stderr or 'Could not format the references')
    p = _Entries()
    p.feed(r.stdout)
    for e in p.entries:
        if e['runs']:
            e['runs'][0]['text'] = e['runs'][0]['text'].lstrip()
            e['runs'][-1]['text'] = e['runs'][-1]['text'].rstrip()
        e['runs'] = [x for x in e['runs'] if x['text']]
    return p.entries
