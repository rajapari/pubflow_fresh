"""W20: what the conversion sandbox removes. Pure Python, no pandoc needed.

Run: python -m pytest services/pandoc/test_safety.py -q
"""
import base64

import pytest

import safety


def doc(*blocks, meta=None):
    return {'pandoc-api-version': [1, 23, 1], 'meta': meta or {}, 'blocks': list(blocks)}


def para(*inlines):
    return {'t': 'Para', 'c': list(inlines)}


def img(src, alt='fig'):
    return {'t': 'Image', 'c': [['', [], []], [{'t': 'Str', 'c': alt}], [src, '']]}


def first_inline(d):
    return d['blocks'][0]['c'][0]


@pytest.mark.parametrize('src', ['/etc/passwd', '../../tmp/other/doc.tex', 'media/../../x.png',
                                 'C:/Windows/win.ini', 'file:///etc/passwd', '\\\\server\\share\\x.png'])
def test_images_outside_the_job_folder_are_left_out(src):
    d = doc(para(img(src)))
    notes = safety.clean(d, fetching=True)
    out = first_inline(d)
    assert out['t'] == 'Span' and out['c'][1] == [{'t': 'Str', 'c': 'fig'}]
    assert notes and 'left out' in notes[0]


@pytest.mark.parametrize('src, kept', [('media/f.png', 'media/f.png'), ('./media/f.png', 'media/f.png'), ('Pictures/1.png', 'Pictures/1.png')])
def test_images_inside_the_job_folder_stay(src, kept):
    d = doc(para(img(src)))
    assert safety.clean(d, fetching=True) == []
    assert first_inline(d)['c'][2][0] == kept


def test_web_images_become_links_only_where_the_writer_would_download_them():
    d = doc(para(img('http://minio:9000/bucket/x.png')))
    safety.clean(d, fetching=False)
    assert first_inline(d)['t'] == 'Image'
    d = doc(para(img('http://minio:9000/bucket/x.png')))
    notes = safety.clean(d, fetching=True)
    assert first_inline(d)['t'] == 'Link' and first_inline(d)['c'][2][0] == 'http://minio:9000/bucket/x.png'
    assert 'not downloaded' in notes[0]


def test_raw_html_is_dropped_and_raw_latex_kept_only_when_asked():
    d = doc(para({'t': 'RawInline', 'c': ['html', '<script>alert(1)</script>']}, {'t': 'Str', 'c': 'ok'}),
            {'t': 'RawBlock', 'c': ['latex', '\\newpage']})
    safety.clean(d, fetching=False)
    assert d['blocks'] == [para({'t': 'Str', 'c': 'ok'})]
    d = doc({'t': 'RawBlock', 'c': ['latex', '\\newpage']}, {'t': 'RawBlock', 'c': ['html', '<iframe>']})
    safety.clean(d, fetching=False, keep_raw=('latex',))
    assert d['blocks'] == [{'t': 'RawBlock', 'c': ['latex', '\\newpage']}]


@pytest.mark.parametrize('url', ['javascript:alert(1)', ' JaVa\tScRiPt:alert(1)', 'vbscript:x', 'data:text/html,<script>'])
def test_unsafe_links_lose_their_target(url):
    d = doc(para({'t': 'Link', 'c': [['', [], []], [{'t': 'Str', 'c': 'x'}], [url, '']]}))
    safety.clean(d, fetching=False)
    assert first_inline(d)['c'][2][0] == ''


@pytest.mark.parametrize('url', ['https://doi.org/10.1/x', 'mailto:a@b.org', '#sec1', 'other.html'])
def test_ordinary_links_stay(url):
    d = doc(para({'t': 'Link', 'c': [['', [], []], [{'t': 'Str', 'c': 'x'}], [url, '']]}))
    safety.clean(d, fetching=False)
    assert first_inline(d)['c'][2][0] == url


def test_event_handler_attributes_are_removed_everywhere():
    span = {'t': 'Span', 'c': [['s', ['c'], [['onclick', 'alert(1)'], ['ONLOAD', 'x'], ['lang', 'ta'], ['srcdoc', '<x>']]], [{'t': 'Str', 'c': 'x'}]]}
    header = {'t': 'Header', 'c': [1, ['h', [], [['onmouseover', 'x'], ['data-x', '1']]], [{'t': 'Str', 'c': 'H'}]]}
    d = doc(header, para(span))
    safety.clean(d, fetching=False)
    assert d['blocks'][0]['c'][1][2] == [['data-x', '1']]
    assert d['blocks'][1]['c'][0]['c'][0][2] == [['lang', 'ta']]


def test_metadata_is_cleaned_too():
    meta = {'title': {'t': 'MetaInlines', 'c': [{'t': 'RawInline', 'c': ['html', '<script>x</script>']}, {'t': 'Str', 'c': 'T'}]}}
    d = doc(meta=meta)
    safety.clean(d, fetching=False)
    assert d['meta']['title']['c'] == [{'t': 'Str', 'c': 'T'}]


def test_metadata_values_are_taken_literally():
    assert safety.to_meta({'title': '<script>alert(1)</script>', 'n': 3, 'open': True, 'tags': ['a']}) == {'t': 'MetaMap', 'c': {
        'title': {'t': 'MetaString', 'c': '<script>alert(1)</script>'},
        'n': {'t': 'MetaString', 'c': '3'}, 'open': {'t': 'MetaBool', 'c': True},
        'tags': {'t': 'MetaList', 'c': [{'t': 'MetaString', 'c': 'a'}]}}}


EVIL_SVG = b'''<?xml version="1.0"?>
<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="10" height="10" onload="alert(1)">
  <script>alert(2)</script>
  <style>@import url(http://evil/x.css); .a { fill: url(http://evil/p); stroke: url(#grad) }</style>
  <foreignObject><iframe src="javascript:alert(3)"/></foreignObject>
  <a xlink:href="javascript:alert(4)"><rect class="a" width="5" height="5" onclick="alert(5)"/></a>
  <image href="file:///etc/passwd"/><use xlink:href="#r"/>
  <set attributeName="href" to="javascript:alert(6)"/>
  <circle r="2" style="fill:url(http://evil/q)"/>
</svg>'''


def test_svg_is_stripped_of_everything_that_runs_or_reaches_out():
    out = safety.sanitize_svg(EVIL_SVG).decode()
    for bad in ('alert', 'script', 'foreignObject', 'iframe', 'onload', 'onclick', '@import', 'http://evil', 'file://', '<set'):
        assert bad not in out, bad
    assert 'url(#grad)' in out and 'href="#r"' in out and '<rect' in out


def test_svg_with_entities_or_not_svg_is_refused():
    assert safety.sanitize_svg(b'<!DOCTYPE svg [<!ENTITY x SYSTEM "file:///etc/passwd">]><svg xmlns="http://www.w3.org/2000/svg">&x;</svg>') is None
    assert safety.sanitize_svg(b'<html><script>x</script></html>') is None
    assert safety.sanitize_svg(b'not xml') is None


def test_svg_data_images_are_sanitised_and_other_data_types_dropped():
    svg = 'data:image/svg+xml;base64,' + base64.b64encode(EVIL_SVG).decode()
    d = doc(para(img(svg)))
    safety.clean(d, fetching=True)
    kept = first_inline(d)['c'][2][0]
    assert kept.startswith('data:image/svg+xml;base64,')
    assert b'alert' not in base64.b64decode(kept.split(',', 1)[1])
    d = doc(para(img('data:text/html;base64,PHNjcmlwdD4=')))
    safety.clean(d, fetching=True)
    assert first_inline(d)['t'] == 'Span'


def test_only_known_input_formats_are_read():
    assert safety.read_command('in.md', 'markdown')[:3] == ['pandoc', '--sandbox', 'in.md']
    with pytest.raises(ValueError):
        safety.read_command('in.rst', 'rst')
