// X4: a publisher's metadata (JATS, BITS, Crossref, ONIX or their own XML)
// becomes their journal or book structure, each item in its workflow.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { EXAMPLE_IMPORT_MAPPING, type ImportItem } from '@pubflow/types'
import { prisma } from '../src/lib/prisma.js'
import { readStructure, parseXml } from '../src/lib/structure-import.js'
import { accountProvider } from '../src/lib/invite.js'
import { makeCaller, registerTestFileForCleanup } from './caller.js'
import { createProofFixture, type ApiFixture } from './fixtures.js'

// Invitations would create real Keycloak accounts.
let kcCount = 0
const realCreateUser = accountProvider.createUser

const JATS = `<?xml version="1.0"?>
<!DOCTYPE article PUBLIC "-//NLM//DTD JATS (Z39.96) Journal Publishing DTD v1.3 20210610//EN" "JATS-journalpublishing1-3.dtd">
<articles>
<article article-type="research-article"><front>
  <journal-meta><journal-title-group><journal-title>Journal of Workflow Studies</journal-title></journal-title-group><issn>1234-5678</issn></journal-meta>
  <article-meta>
    <article-id pub-id-type="doi">10.9999/jws.2026.001</article-id>
    <title-group><article-title>Engines of <italic>editorial</italic> flow</article-title></title-group>
    <contrib-group>
      <contrib contrib-type="author" corresp="yes"><contrib-id contrib-id-type="orcid">https://orcid.org/0000-0002-1825-0097</contrib-id>
        <name><surname>Okafor</surname><given-names>Ada</given-names></name><email>ada@example.org</email><xref ref-type="aff" rid="a1">1</xref></contrib>
      <contrib contrib-type="author"><name><surname>Lind</surname><given-names>Per</given-names></name><xref ref-type="aff" rid="a1">1</xref></contrib>
    </contrib-group>
    <aff id="a1"><label>1</label>University of Somewhere</aff>
    <pub-date pub-type="epub"><day>05</day><month>03</month><year>2026</year></pub-date>
    <volume>12</volume><issue>2</issue>
    <abstract><p>How work moves.</p><p>And why.</p></abstract>
    <kwd-group><kwd>workflow</kwd><kwd>publishing</kwd></kwd-group>
  </article-meta></front></article>
<article><front><article-meta>
    <article-id pub-id-type="doi">10.9999/jws.2026.002</article-id>
    <title-group><article-title>A second article</article-title></title-group>
    <contrib-group><contrib contrib-type="author"><string-name>Mei Chen</string-name></contrib></contrib-group>
    <pub-date pub-type="epub"><year>2026</year></pub-date><volume>12</volume><issue>2</issue>
</article-meta></front></article>
</articles>`

const BITS = `<book><book-meta>
  <book-title-group><book-title>Collected Essays on Peer Review</book-title></book-title-group>
  <contrib-group><contrib contrib-type="editor"><name><surname>Rossi</surname><given-names>Lia</given-names></name><email>lia@example.org</email></contrib></contrib-group>
  <isbn publication-format="print">978-3-16-148410-0</isbn>
</book-meta><book-body>
  <book-part book-part-type="part"><book-part-meta><title-group><title>Part I</title></title-group></book-part-meta><body>
    <book-part book-part-type="chapter" id="ch1"><book-part-meta><title-group><title>Why review</title></title-group>
      <contrib-group><contrib><name><surname>Ng</surname><given-names>Sam</given-names></name></contrib></contrib-group></book-part-meta></book-part>
  </body></book-part>
  <book-part book-part-type="chapter" id="ch2"><book-part-meta><title-group><title>How review</title></title-group>
    <contrib-group><contrib><name><surname>Diaz</surname><given-names>Ana</given-names></name></contrib></contrib-group></book-part-meta></book-part>
</book-body></book>`

const CROSSREF_JOURNAL = `<doi_batch xmlns="http://www.crossref.org/schema/5.3.1" xmlns:jats="http://www.ncbi.nlm.nih.gov/JATS1"><head><registrant>Example Press</registrant></head><body>
<journal><journal_metadata><full_title>Journal of Imports</full_title><issn>2222-3333</issn></journal_metadata>
<journal_issue><publication_date><year>2025</year></publication_date><journal_volume><volume>4</volume></journal_volume><issue>1</issue></journal_issue>
<journal_article><titles><title>Imported one</title></titles>
  <contributors><person_name contributor_role="author" sequence="first"><given_name>Kim</given_name><surname>Park</surname><ORCID>https://orcid.org/0000-0001-5109-3700</ORCID></person_name></contributors>
  <jats:abstract><jats:p>About <jats:italic>imports</jats:italic>.</jats:p></jats:abstract>
  <publication_date media_type="online"><month>02</month><day>10</day><year>2025</year></publication_date>
  <doi_data><doi>10.8888/imp.1</doi></doi_data></journal_article>
<journal_article><titles><title>Imported two</title></titles><doi_data><doi>10.8888/imp.2</doi></doi_data></journal_article>
</journal></body></doi_batch>`

const CROSSREF_BOOK = `<doi_batch><body>
<book book_type="reference"><book_metadata><titles><title>Encyclopedia of Presses</title></titles>
  <contributors><person_name contributor_role="editor" sequence="first"><given_name>Ola</given_name><surname>Berg</surname></person_name></contributors>
  <publication_date><year>2024</year></publication_date><isbn>9780000000017</isbn><doi_data><doi>10.7777/enc</doi></doi_data></book_metadata>
  <content_item component_type="reference_entry"><titles><title>Aldine Press</title></titles><component_number>1</component_number><doi_data><doi>10.7777/enc.1</doi></doi_data></content_item>
</book></body></doi_batch>`

const product = (p: { ref: string; isbn: string; title: string; status: string; extra?: string; contributors?: string; related?: string }) => `
<Product><RecordReference>${p.ref}</RecordReference>
  <ProductIdentifier><ProductIDType>15</ProductIDType><IDValue>${p.isbn}</IDValue></ProductIdentifier>
  <DescriptiveDetail><ProductComposition>00</ProductComposition><ProductForm>BB</ProductForm>
    <TitleDetail><TitleType>01</TitleType><TitleElement><TitleElementLevel>01</TitleElementLevel><TitleText>${p.title}</TitleText></TitleElement></TitleDetail>
    ${p.contributors ?? ''}${p.extra ?? ''}
  </DescriptiveDetail>
  <PublishingDetail><Publisher><PublisherName>Harbour Books</PublisherName></Publisher><PublishingStatus>${p.status}</PublishingStatus>
    <PublishingDate><PublishingDateRole>01</PublishingDateRole><Date>20270115</Date></PublishingDate></PublishingDetail>
  ${p.related ?? ''}
</Product>`
const author = (n: string, email = '') => `<Contributor><SequenceNumber>1</SequenceNumber><ContributorRole>A01</ContributorRole><PersonName>${n}</PersonName>${email ? `<ContributorContact><EmailAddress>${email}</EmailAddress></ContributorContact>` : ''}</Contributor>`
const ONIX = `<ONIXMessage release="3.0"><Header><Sender><SenderName>Harbour Books</SenderName></Sender></Header>
${product({ ref: 'novel', isbn: '9781111111113', title: 'The Lighthouse Keeper', status: '02', contributors: author('Rui Costa', 'rui@example.org'), extra: '<Subject><SubjectSchemeIdentifier>10</SubjectSchemeIdentifier><SubjectCode>FIC019000</SubjectCode></Subject>' })}
${product({ ref: 'set', isbn: '9782222222226', title: 'A History of the Book', status: '04', related: '<RelatedMaterial><RelatedProduct><ProductRelationCode>01</ProductRelationCode><ProductIdentifier><ProductIDType>15</ProductIDType><IDValue>9783333333339</IDValue></ProductIdentifier></RelatedProduct><RelatedProduct><ProductRelationCode>01</ProductRelationCode><ProductIdentifier><ProductIDType>15</ProductIDType><IDValue>9784444444442</IDValue></ProductIdentifier></RelatedProduct></RelatedMaterial>' })}
${product({ ref: 'v1', isbn: '9783333333339', title: 'Volume 1: Manuscripts', status: '04', contributors: author('June Ito') })}
${product({ ref: 'v2', isbn: '9784444444442', title: 'Volume 2: Print', status: '04', contributors: author('June Ito') })}
${product({ ref: 'text', isbn: '9785555555555', title: 'Statistics for Editors', status: '02', contributors: author('Bo Li'), extra: '<AudienceCode>05</AudienceCode>' })}
</ONIXMessage>`

const CUSTOM = `<catalogue name="Harbour list">
  <title id="hb-1" kind="edited"><name>Essays on Ink</name><isbn>978-0-00-000001-1</isbn>
    <people><person role="editor"><name>Tess Moor</name><email>tess@example.org</email></person></people>
    <chapters><chapter id="hb-1-1" n="1"><name>Iron gall</name><person role="author"><name>Al Roe</name></person></chapter></chapters>
  </title>
  <title id="hb-2" kind="novel"><name>Night Ferry</name><released>yes</released><year>2025</year></title>
</catalogue>`

const file = (content: string, name = 'meta.xml') => [{ name, content }]
const find = (items: ImportItem[], title: string): ImportItem | undefined => {
  for (const it of items) { if (it.title === title) return it; const c = find(it.children, title); if (c) return c }
  return undefined
}

describe('reading each format', () => {
  it('JATS: articles, their issue, authors with ORCID, email and affiliation', () => {
    const s = readStructure(file(JATS), { publicationType: 'JOURNAL' })
    expect(s.source).toBe('jats')
    expect(s.publication).toMatchObject({ title: 'Journal of Workflow Studies', issn: '1234-5678' })
    expect(s.issues).toEqual([expect.objectContaining({ ref: '12/2/2026', volume: 12, number: 2, year: 2026 })])
    const a = s.items[0]
    expect(a).toMatchObject({ title: 'Engines of editorial flow', doi: '10.9999/jws.2026.001', workflowKey: 'journal-article', status: 'PUBLISHED', order: 1, issueRef: '12/2/2026', keywords: ['workflow', 'publishing'] })
    expect(a.abstract).toBe('How work moves. And why.')
    expect(a.contributors[0]).toMatchObject({ name: 'Ada Okafor', email: 'ada@example.org', orcid: '0000-0002-1825-0097', affiliation: 'University of Somewhere', lead: true })
    expect(s.items[1].contributors[0].name).toBe('Mei Chen')
    expect(s.items[1].order).toBe(2)
  })

  it('BITS: an edited book with chapters inside parts', () => {
    const s = readStructure(file(BITS), { publicationType: 'BOOK' })
    const b = s.items[0]
    expect(b).toMatchObject({ workflowKey: 'edited-volume', isbn: '9783161484100', ref: '9783161484100', status: 'CHAPTERS_IN_PROGRESS' })
    expect(b.contributors[0]).toMatchObject({ name: 'Lia Rossi', role: 'editor', lead: true })
    expect(b.children.map(c => [c.title, c.workflowKey, c.order, c.extra.part])).toEqual([['Why review', 'chapter', 1, 'Part I'], ['How review', 'chapter', 2, null]])
    expect(b.children[0].status).toBe('SUBMITTED')
  })

  it('Crossref: a journal issue, and a reference work with its entries, all published', () => {
    const j = readStructure(file(CROSSREF_JOURNAL), { publicationType: 'JOURNAL' })
    expect(j.publication).toMatchObject({ title: 'Journal of Imports', publisherName: 'Example Press' })
    expect(j.items.map(i => [i.doi, i.status, i.issueRef])).toEqual([['10.8888/imp.1', 'PUBLISHED', '4/1/2025'], ['10.8888/imp.2', 'PUBLISHED', '4/1/2025']])
    expect(j.items[0].abstract).toBe('About imports.')
    expect(j.items[0].publishedAt).toBe('2025-02-10')
    const b = readStructure(file(CROSSREF_BOOK), { publicationType: 'BOOK' })
    expect(b.items[0]).toMatchObject({ workflowKey: 'reference-work', status: 'PUBLISHED' })
    expect(b.items[0].children[0]).toMatchObject({ title: 'Aldine Press', workflowKey: 'reference-entry', status: 'PUBLISHED', doi: '10.7777/enc.1' })
  })

  it('ONIX: fiction, a textbook, and a set holding its volumes', () => {
    const s = readStructure(file(ONIX), { publicationType: 'BOOK' })
    expect(s.publication.publisherName).toBe('Harbour Books')
    const novel = find(s.items, 'The Lighthouse Keeper')!
    expect(novel).toMatchObject({ workflowKey: 'trade-fiction', status: 'PROPOSAL_REVIEW', isbn: '9781111111113' })
    expect(novel.contributors[0]).toMatchObject({ email: 'rui@example.org', lead: true })
    expect(find(s.items, 'Statistics for Editors')?.workflowKey).toBe('textbook')
    const set = s.items.find(i => i.title === 'A History of the Book')!
    expect(set).toMatchObject({ workflowKey: 'multi-volume-set', status: 'PUBLISHED' })
    expect(set.children.map(c => c.title)).toEqual(['Volume 1: Manuscripts', 'Volume 2: Print'])
    expect(s.items).toHaveLength(3) // the volumes moved into the set
  })

  it('your own XML, through a field mapping', () => {
    const s = readStructure(file(CUSTOM), { mapping: EXAMPLE_IMPORT_MAPPING, publicationType: 'BOOK' })
    expect(s.source).toBe('custom')
    expect(s.publication.title).toBe('Harbour list')
    expect(s.items[0]).toMatchObject({ ref: 'hb-1', workflowKey: 'edited-volume', isbn: '9780000000011' })
    expect(s.items[0].children[0]).toMatchObject({ ref: 'hb-1-1', title: 'Iron gall', workflowKey: 'chapter', order: 1 })
    expect(s.items[1]).toMatchObject({ workflowKey: 'trade-fiction', status: 'PUBLISHED', publishedAt: '2025-01-01' })
  })

  it('says what it could not read, and never expands DTD entities', () => {
    const s = readStructure([{ name: 'x.xml', content: '<nothing/>' }, { name: 'bad.xml', content: '<a><c></a>' }], { publicationType: 'JOURNAL' })
    expect(s.warnings.join(' ')).toMatch(/x\.xml: not JATS, BITS, Crossref or ONIX/)
    expect(s.warnings.join(' ')).toMatch(/bad\.xml: not readable XML/)
    const bomb = '<?xml version="1.0"?><!DOCTYPE a [<!ENTITY x "xxxxxxxxxx"><!ENTITY y "&x;&x;&x;&x;">]><a>&y;</a>'
    expect(JSON.stringify(parseXml(bomb))).not.toContain('xxxxxxxxxx')
  })
})

// ── Through the API ──────────────────────────────────────

let fx: ApiFixture
let eic: { id: string; email: string }
const teardownSharedConnections = registerTestFileForCleanup()
const chief = () => makeCaller({ id: eic.id, role: 'EDITOR_IN_CHIEF', tenantId: fx.tenantId, email: eic.email } as never)

beforeAll(async () => {
  accountProvider.createUser = async () => `kc-import-${Date.now()}-${kcCount++}`
  fx = await createProofFixture('import')
  eic = await prisma.user.create({ data: { tenantId: fx.tenantId, role: 'EDITOR_IN_CHIEF', keycloakId: `kc-imp-eic-${fx.tenantId}`, email: `eic-imp-${fx.tenantId.slice(0, 8)}@test.local` } })
})
afterAll(async () => { accountProvider.createUser = realCreateUser; await fx.cleanup(); await teardownSharedConnections() })

describe('importing', () => {
  it('a Crossref deposit into a journal: an issue and its published articles; again, it updates', async () => {
    const preview = await chief().structureImport.preview({ files: file(CROSSREF_JOURNAL), publicationId: fx.publicationId })
    expect(preview.counts).toMatchObject({ items: 2, create: 2, update: 0, issues: 1 })
    expect(preview.blocking).toBe(0)
    const res = await chief().structureImport.commit({ publicationId: fx.publicationId, structure: preview.structure })
    expect(res).toMatchObject({ created: 2, updated: 0, issues: 1 })
    const rows = await prisma.submission.findMany({ where: { publicationId: fx.publicationId, importRef: { in: ['10.8888/imp.1', '10.8888/imp.2'] } }, include: { issue: true, workflowLogs: true } })
    expect(rows.map(r => r.status)).toEqual(['PUBLISHED', 'PUBLISHED'])
    expect(rows[0].issue).toMatchObject({ volume: 4, number: 1, year: 2025 })
    expect(rows[0].workflowLogs[0].note).toBe('Imported from CROSSREF metadata')
    // Nobody had an account: the importing editor holds them.
    expect(rows[0].authorId).toBe(eic.id)

    const again = await chief().structureImport.preview({ files: file(CROSSREF_JOURNAL), publicationId: fx.publicationId })
    expect(again.counts).toMatchObject({ create: 0, update: 2 })
    const second = await chief().structureImport.commit({ publicationId: fx.publicationId, structure: again.structure })
    expect(second).toMatchObject({ created: 0, updated: 2 })
    expect(await prisma.issue.count({ where: { publicationId: fx.publicationId, volume: 4, number: 1, year: 2025 } })).toBe(1)
  })

  it('ONIX into a new book list: a set with its volumes, and the novelist invited', async () => {
    const preview = await chief().structureImport.preview({ files: file(ONIX), publicationType: 'BOOK' })
    const novel = find(preview.structure.items, 'The Lighthouse Keeper')!
    expect(novel.contributors[0].account).toBe('invite')
    const res = await chief().structureImport.commit({ newPublication: { title: 'Harbour Books list', type: 'BOOK' }, structure: preview.structure })
    expect(res.warnings).toEqual([])
    expect(res).toMatchObject({ created: 5, invited: 1 })
    const set = await prisma.submission.findFirstOrThrow({ where: { tenantId: fx.tenantId, importRef: '9782222222226' }, include: { chapters: true } })
    expect(set).toMatchObject({ workflowKey: 'multi-volume-set', status: 'PUBLISHED', publicationId: res.publicationId })
    expect(set.chapters.map(c => c.title).sort()).toEqual(['Volume 1: Manuscripts', 'Volume 2: Print'])
    const invited = await prisma.user.findFirstOrThrow({ where: { tenantId: fx.tenantId, email: 'rui@example.org' } })
    expect(invited).toMatchObject({ status: 'INVITED', role: 'AUTHOR', firstName: 'Rui', lastName: 'Costa' })
    const book = await prisma.submission.findFirstOrThrow({ where: { tenantId: fx.tenantId, importRef: '9781111111113' } })
    expect(book).toMatchObject({ authorId: invited.id, workflowKey: 'trade-fiction', status: 'PROPOSAL_REVIEW' })
    expect((book.importedMetadata as Record<string, unknown>).subjects).toEqual(['10:FIC019000'])
  })

  it('matches contributors to existing accounts, and keeps the publisher’s corrections', async () => {
    const author = await prisma.user.findUniqueOrThrow({ where: { id: fx.authorId } })
    const xml = BITS.replace('lia@example.org', author.email)
    const preview = await chief().structureImport.preview({ files: file(xml), publicationType: 'BOOK' })
    expect(preview.structure.items[0].contributors[0]).toMatchObject({ account: 'match', userId: author.id })
    // The publisher retitles a chapter and starts it further on.
    preview.structure.items[0].children[1].title = 'How review works'
    preview.structure.items[0].children[1].status = 'ACCEPTED'
    const res = await chief().structureImport.commit({ newPublication: { title: 'Essays list', type: 'BOOK' }, structure: preview.structure })
    const vol = await prisma.submission.findFirstOrThrow({ where: { tenantId: fx.tenantId, importRef: '9783161484100' }, include: { chapters: true } })
    expect(vol).toMatchObject({ authorId: author.id, status: 'CHAPTERS_IN_PROGRESS', publicationId: res.publicationId })
    expect(vol.chapters.find(c => c.title === 'How review works')?.status).toBe('ACCEPTED')
  })

  it('refuses what the workflows don’t allow', async () => {
    // Journal articles into a book list.
    const preview = await chief().structureImport.preview({ files: file(JATS), publicationType: 'BOOK' })
    expect(preview.blocking).toBeGreaterThan(0)
    expect(preview.problems.join(' ')).toMatch(/can't be started in a book list/)
    await expect(chief().structureImport.commit({ newPublication: { title: 'Wrong list', type: 'BOOK' }, structure: preview.structure }))
      .rejects.toThrow(/Fix these first/)
    // A stage the workflow doesn't have.
    const ok = await chief().structureImport.preview({ files: file(CROSSREF_BOOK), publicationType: 'BOOK' })
    ok.structure.items[0].children[0].status = 'PEER_REVIEW'
    ok.structure.items[0].children[0].workflowKey = 'chapter'
    await expect(chief().structureImport.commit({ newPublication: { title: 'Encyclopedia list', type: 'BOOK' }, structure: ok.structure }))
      .rejects.toThrow(/an entry here follows one of: Reference entry/)
    // Only the editor-in-chief and above import.
    await expect(makeCaller({ id: fx.editorId, role: 'SECTION_EDITOR', tenantId: fx.tenantId } as never).structureImport.preview({ files: file(JATS) }))
      .rejects.toThrow()
  })

  it('saves a field mapping for the publisher’s own XML', async () => {
    const { id } = await chief().structureImport.saveMapping({ name: 'Harbour catalogue', mapping: EXAMPLE_IMPORT_MAPPING })
    expect((await chief().structureImport.mappings()).map(m => m.name)).toContain('Harbour catalogue')
    const preview = await chief().structureImport.preview({ files: file(CUSTOM), publicationType: 'BOOK', source: 'custom', mappingId: id })
    expect(preview.counts.items).toBe(3)
    await chief().structureImport.removeMapping({ id })
    expect(await chief().structureImport.mappings()).toEqual([])
  })
})
