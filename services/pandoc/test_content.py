"""Content masters (X1): Word in, JATS/BITS master, editing copy back out.
Needs pandoc on PATH (run inside the pandoc container)."""
import base64, os, subprocess, tempfile, unittest

import content as m

META = {
    'title': 'Tidal Patterns in Small Estuaries',
    'abstract': 'We measured tides.\n\nThey were regular.',
    'keywords': ['tides', 'estuaries'],
    'doi': '10.1234/tp.1',
    'contributors': [
        {'given': 'Ann', 'surname': 'Lee', 'role': 'author', 'orcid': '0000-0002-1825-0097',
         'email': 'ann@example.org', 'affiliation': 'Uni X', 'corresponding': True},
        {'given': 'Bo', 'surname': 'Ray', 'role': 'author', 'email': 'bo@example.org', 'affiliation': 'Uni X'},
    ],
    'journal': {'title': 'Journal of Tests', 'issn': '1234-5678'},
    'publisherName': 'Test Press',
    'copyright': {'statement': '© 2026 The authors', 'year': '2026', 'holder': 'The authors'},
    'license': {'type': 'open-access', 'link': 'https://creativecommons.org/licenses/by/4.0/', 'text': 'CC BY 4.0'},
    'issue': {'volume': 3, 'number': 2},
}

MANUSCRIPT = """Tidal Patterns in Small Estuaries

Ann Lee, Bo Ray

Uni X

# Abstract

We measured tides.

# Introduction

Tides matter.[^1]

## Methods

| a | b |
|---|---|
| 1 | 2 |

# Results

They were regular.

[^1]: A footnote.
"""


def docx(md, tmp):
    src, out = os.path.join(tmp, 'pubflow-src.md'), os.path.join(tmp, 'pubflow-src.docx')
    with open(src, 'w', encoding='utf-8') as fh:
        fh.write(md)
    subprocess.run(['pandoc', src, '-o', out], check=True, cwd=tmp)
    with open(out, 'rb') as fh:
        data = fh.read()
    os.remove(src); os.remove(out)
    return data


# A 1x1 PNG.
PNG = base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==')


class MasterTests(unittest.TestCase):
    def setUp(self):
        self.tmpdir = tempfile.TemporaryDirectory()
        self.tmp = self.tmpdir.name

    def tearDown(self):
        self.tmpdir.cleanup()

    def test_article_front_from_record_body_from_file(self):
        root, media, notes, _ = m.build('jats', META, 'docx', docx(MANUSCRIPT, self.tmp), self.tmp)
        xml = m.serialise(root)
        self.assertIn('JATS (Z39.96) Journal Archiving and Interchange DTD with MathML3 v1.3', xml)
        r = m.parse(xml)
        self.assertEqual(r.get('dtd-version'), '1.3')
        self.assertEqual(m._text_of(r.find('front/article-meta/title-group/article-title')), META['title'])
        self.assertEqual(r.find('front/article-meta/article-id').text, '10.1234/tp.1')
        contribs = r.findall('front/article-meta/contrib-group/contrib')
        self.assertEqual(len(contribs), 2)
        # Only the corresponding author's email is published.
        self.assertEqual([c.findtext('email') for c in contribs], ['ann@example.org', None])
        self.assertEqual(len(r.findall('front/article-meta/abstract/p')), 2)
        self.assertEqual(r.findtext('front/article-meta/volume'), '3')
        # The typed title, names and abstract left the body.
        titles = [m._text_of(s.find('title')) for s in r.findall('body/sec')]
        self.assertEqual(titles, ['Introduction', 'Results'])
        self.assertTrue(any('above the first heading' in n for n in notes))
        self.assertTrue(any('abstract' in n for n in notes))
        self.assertIsNotNone(r.find('back/fn-group/fn'))
        self.assertEqual(m.check_ids(r), [])

    def test_publishing_flavour(self):
        root, *_ = m.build('jats', META, 'docx', docx(MANUSCRIPT, self.tmp), self.tmp, 'publishing')
        self.assertIn('Journal Publishing DTD with MathML3 v1.3', m.serialise(root))

    def test_book_one_part_per_chapter(self):
        meta = {**META, 'isbn': ['9780000000002'], 'bookType': 'monograph'}
        root, *_ = m.build('book', meta, 'docx', docx(MANUSCRIPT, self.tmp), self.tmp)
        xml = m.serialise(root)
        self.assertIn('BITS Book Interchange DTD v2.1', xml)
        r = m.parse(xml)
        self.assertEqual(r.tag, 'book')
        self.assertEqual(r.findtext('book-meta/book-title-group/book-title'), META['title'])
        self.assertEqual(r.findtext('book-meta/isbn'), '9780000000002')
        parts = r.findall('book-body/book-part')
        self.assertEqual([m._text_of(p.find('book-part-meta/title-group/title')) for p in parts], ['Introduction', 'Results'])
        self.assertIsNotNone(r.find('book-back/fn-group'))

    def test_fragment_and_assembly(self):
        ch1 = {**META, 'title': 'Chapter one', 'partType': 'chapter', 'book': {'title': 'Edited Book'}}
        ch2 = {**META, 'title': 'Chapter two', 'partType': 'chapter', 'book': {'title': 'Edited Book'},
               'contributors': [{'given': 'Cy', 'surname': 'Dee', 'role': 'author'}]}
        p1, *_ = m.build('part', ch1, 'markdown', b'# Start\n\nOne.[^1]\n\n[^1]: Note.\n', self.tmp)
        p2, *_ = m.build('part', ch2, 'markdown', b'# Start\n\nTwo.[^1]\n\n[^1]: Note.\n', self.tmp)
        self.assertEqual(p1.tag, 'book-part-wrapper')
        self.assertEqual(p1.findtext('book-meta/book-title-group/book-title'), 'Edited Book')
        book = m.assemble({'title': 'Edited Book', 'contributors': [{'given': 'Ed', 'surname': 'Itor', 'role': 'editor'}]},
                          [m.serialise(p1), m.serialise(p2)])
        parts = book.findall('book-body/book-part')
        self.assertEqual([p.findtext('book-part-meta/title-group/title') for p in parts], ['Chapter one', 'Chapter two'])
        # Each chapter keeps its people; ids no longer clash.
        self.assertEqual(parts[1].findtext('book-part-meta/contrib-group/contrib/name/surname'), 'Dee')
        self.assertEqual(m.check_ids(book), [])
        # Outputs read it as one article: a section per chapter, with bylines.
        art = m.as_article(m.serialise(book))
        secs = art.findall('body/sec')
        self.assertEqual([s.findtext('title') for s in secs], ['Chapter one', 'Chapter two'])
        self.assertIn('Cy Dee', m._text_of(secs[1].find('p')))

    def test_round_trip_through_an_edit(self):
        root, *_ = m.build('jats', META, 'docx', docx(MANUSCRIPT, self.tmp), self.tmp)
        edit = m.editing_copy(m.serialise(root), self.tmp)
        self.assertTrue(edit.startswith(b'PK'))
        # The editing copy has the body only: edited and read back.
        md = subprocess.run(['pandoc', '-f', 'docx', '-t', 'markdown'], input=edit, capture_output=True, check=True).stdout.decode()
        self.assertNotIn('We measured tides', md)
        self.assertIn('Tides matter', md)
        edited = docx(md.replace('Tides matter.', 'Tides matter a great deal.'), self.tmp)
        again, *_ = m.build('jats', META, 'docx', edited, self.tmp)
        self.assertIn('Tides matter a great deal.', m._text_of(again.find('body')))
        self.assertEqual(m._text_of(again.find('front/article-meta/title-group/article-title')), META['title'])

    def test_xml_edit_keeps_body_and_refreshes_front(self):
        root, *_ = m.build('jats', META, 'docx', docx(MANUSCRIPT, self.tmp), self.tmp)
        xml = m.serialise(root).replace('Tides matter.', 'Tides matter (edited).').replace(META['title'], 'Hand-changed title')
        again, _, notes, _ = m.build('jats', META, 'xml', xml.encode(), self.tmp)
        self.assertIn('Tides matter (edited).', m._text_of(again.find('body')))
        self.assertEqual(m._text_of(again.find('front/article-meta/title-group/article-title')), META['title'])

    def test_refuses_what_it_cannot_use(self):
        with self.assertRaises(m.ContentError):
            m.build('jats', META, 'xml', b'<a><c></a>', self.tmp)
        with self.assertRaises(m.ContentError):
            m.build('jats', META, 'xml', b'<html/>', self.tmp)
        with self.assertRaises(m.ContentError):
            m.build('jats', META, 'markdown', b'   \n', self.tmp)
        # A declared entity is never expanded.
        bomb = b'<?xml version="1.0"?><!DOCTYPE a [<!ENTITY x "boom">]><article><body><p>&x;</p></body></article>'
        with self.assertRaises(m.ContentError):
            m.build('jats', META, 'xml', bomb, self.tmp)

    def test_images_travel_with_the_master(self):
        with open(os.path.join(self.tmp, 'pubflow-fig.png'), 'wb') as fh:
            fh.write(PNG)
        data = docx('# Results\n\n![A figure](pubflow-fig.png)\n', self.tmp)
        os.remove(os.path.join(self.tmp, 'pubflow-fig.png'))
        with tempfile.TemporaryDirectory() as work:
            root, media, *_ = m.build('jats', META, 'docx', data, work)
        hrefs = [g.get(f'{{{m.XLINK}}}href') for g in root.iter() if g.tag in ('graphic', 'inline-graphic')]
        self.assertEqual(len(hrefs), 1)
        self.assertIn(hrefs[0], media)
        self.assertFalse(hrefs[0].startswith('./'))

    def test_assembled_parts_keep_their_own_images(self):
        frag = lambda title: m.serialise(m.build('part', {'title': title, 'book': {'title': 'B'}}, 'xml',
            f'<article><body><sec id="s1"><title>T</title><fig id="f1"><graphic xmlns:xlink="{m.XLINK}" xlink:href="media/image1.png"/></fig></sec></body></article>'.encode(),
            self.tmp)[0])
        book = m.assemble({'title': 'B'}, [frag('One'), frag('Two')])
        hrefs = [g.get(f'{{{m.XLINK}}}href') for g in book.iter('graphic')]
        self.assertEqual(hrefs, ['p1/media/image1.png', 'p2/media/image1.png'])

    def test_a_volume_names_its_set(self):
        root, *_ = m.build('book', {'title': 'Vol 2', 'collection': {'title': 'The Set', 'volume': 2}}, 'markdown', b'# One\n\nText.\n', self.tmp)
        self.assertEqual([c.tag for c in root][:2], ['collection-meta', 'book-meta'])
        self.assertEqual(root.findtext('collection-meta/volume-in-collection/volume-number'), '2')

    def test_article_authoring_tag_set(self):
        root, *_ = m.build('jats', META, 'docx', docx(MANUSCRIPT, self.tmp), self.tmp, 'articleauthoring')
        self.assertIn('Article Authoring DTD with MathML3 v1.3', m.serialise(root))
        self.assertEqual([c.tag for c in root.find('front')], ['article-meta'])
        am = root.find('front/article-meta')
        self.assertIsNone(am.find('article-id'))
        # Each affiliation sits inside its contributor; no cross-references.
        self.assertEqual(am.findtext('contrib-group/contrib/aff/institution'), 'Uni X')
        self.assertIsNone(am.find('contrib-group/aff'))
        # Footnotes stay in the text: no <back> for them.
        self.assertIsNone(root.find('back/fn-group'))
        self.assertIsNotNone(root.find('body').find('.//fn'))

    def test_xml_edit_in_the_authoring_tag_set_is_rewritten_for_it(self):
        root, *_ = m.build('jats', META, 'docx', docx(MANUSCRIPT, self.tmp), self.tmp)
        again, *_ = m.build('jats', META, 'xml', m.serialise(root).encode(), self.tmp, 'articleauthoring')
        self.assertIsNone(again.find('back/fn-group'))
        self.assertIn('Tides matter', m._text_of(again.find('body')))

    def test_a_fragment_keeps_book_and_part_people_apart(self):
        meta = {**META, 'title': 'Ch', 'book': {**META, 'title': 'Book'}}
        root, *_ = m.build('part', meta, 'markdown', b'# A\n\nText.\n', self.tmp)
        self.assertEqual(m.check_ids(root), [])
        self.assertIsNotNone(root.find("book-meta/contrib-group/aff[@id='book-aff1']"))

    def test_document_without_headings_is_one_chapter(self):
        root, *_ = m.build('book', {'title': 'Plain'}, 'markdown', b'Just text.\n\nMore text.\n', self.tmp)
        parts = root.findall('book-body/book-part')
        self.assertEqual(len(parts), 1)
        self.assertEqual(parts[0].findtext('book-part-meta/title-group/title'), 'Plain')


if __name__ == '__main__':
    unittest.main()
