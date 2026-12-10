// What Crossref is sent: the order and content of elements it validates.
import { describe, it, expect } from 'vitest'
import { writeFileSync } from 'node:fs'
import { buildDepositXml, type CrossRefIssue } from '../src/lib/crossref.js'
import { articleUrl } from '../src/lib/public-url.js'

const now = new Date(2026, 11, 10)
const issue = (extra: Partial<CrossRefIssue> = {}): CrossRefIssue => ({
  doiPrefix: '10.1234', journalTitle: 'Journal & Co', issn: '1234-5679', year: 2027,
  articles: [{
    doi: '10.1234/2026.abc', title: 'A <b> study', firstName: 'Ada', lastName: 'Lovelace', orcid: '0000-0002-1825-0097',
    coAuthors: [{ name: 'Plato' }, { name: '' }],
    resourceUrl: articleUrl('https://x.test/', 'acme', { id: 'i', doi: '10.1234/2026.abc' }), pubDate: now,
  }],
  ...extra,
})
const xml = (extra?: Partial<CrossRefIssue>) => buildDepositXml(issue(extra), now, 'doi@x.test')
const issueBlock = (s: string) => /<journal_issue>[\s\S]*<\/journal_issue>/.exec(s)![0]

describe('Crossref deposit', () => {
  it('names a special issue and dates it by when it came out, not its planned year', () => {
    const out = xml({ title: 'Deep Learning', isSpecial: true, publishedAt: now })
    const block = issueBlock(out)
    expect(block).toContain('<titles><title>Deep Learning</title></titles>')
    expect(block).toContain('<month>12</month><day>10</day><year>2026</year>')
    expect(block).not.toMatch(/2027|journal_volume|<issue>/)
    if (process.env.CROSSREF_XML_OUT) writeFileSync(process.env.CROSSREF_XML_OUT, out)
  })

  it('keeps a numbered issue\'s cover year, without a made-up month and day', () => {
    const block = issueBlock(xml({ volume: 3, number: 2, title: 'Winter', publishedAt: now }))
    expect(block).toContain('<publication_date media_type="online"><year>2027</year></publication_date>')
    expect(block).toContain('<volume>3</volume>')
    expect(block).not.toContain('Winter')
  })

  it('sends results to the configured address and links to the article\'s real page', () => {
    const out = xml()
    expect(out).toContain('<email_address>doi@x.test</email_address>')
    expect(out).toContain('<resource>https://x.test/acme/articles/10.1234/2026.abc</resource>')
  })

  it('copes with one-word and missing names', () => {
    const out = xml()
    expect(out).toContain('<surname>Plato</surname>')
    expect(out).not.toContain('<given_name></given_name>')
    expect(out).not.toContain('reference_distribution_opts') // not in schema 5.4.0
    expect(out.match(/<person_name/g)).toHaveLength(2)
  })
})
