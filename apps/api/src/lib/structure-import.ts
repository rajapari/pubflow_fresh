// Structure import (X4): read a publisher's metadata files into one shape
// (packages/types/src/structure-import.ts). Reading only: matching people
// to accounts and creating anything happens in the router, after the
// publisher has seen and corrected the preview.
//
// JATS (journal articles), BITS (books and their parts), Crossref deposits
// (journals, issues, articles; books and chapters), ONIX 3.0 with reference
// tags (books, sets, series), and a publisher's own XML through a mapping.
import { XMLParser, XMLValidator } from 'fast-xml-parser'
import {
  movesFrom, workflowFor,
  type ContributorRole, type ImportContributor, type ImportIssue, type ImportItem, type ImportMapping,
  type ImportMappingLevel, type ImportSource, type ImportStructure, type SubmissionStatus, type WorkflowKey,
} from '@pubflow/types'

type Node = any // a parsed XML element

// ── Reading XML ─────────────────────────────────────────

// Inline formatting inside titles and abstracts (JATS, BITS, Crossref's
// jats: abstracts) would split the text into pieces; drop the tags, keep
// the words.
const INLINE_TAGS = /<\/?(?:[\w-]+:)?(?:italic|bold|sup|sub|sc|underline|overline|monospace|roman|sans-serif|styled-content|named-content|inline-formula|i|b|u|em|strong|span|break|br)(?:\s[^>]*)?\/?>/g

export function parseXml(xml: string): Node {
  const parser = new XMLParser({
    ignoreAttributes: false, attributeNamePrefix: '@', removeNSPrefix: true, textNodeName: '#text',
    parseTagValue: false, parseAttributeValue: false, trimValues: true, processEntities: true, htmlEntities: true,
  })
  // No DTDs: nothing to fetch, nothing to expand.
  const clean = xml.replace(/<!DOCTYPE[^[>]*(\[[\s\S]*?\])?\s*>/gi, '').replace(INLINE_TAGS, '')
  const valid = XMLValidator.validate(clean)
  if (valid !== true) throw new Error(`${valid.err.msg} (line ${valid.err.line})`)
  return parser.parse(clean)
}

const arr = (x: unknown): Node[] => (x == null ? [] : Array.isArray(x) ? x : [x])
const kids = (n: Node, name: string): Node[] => (n && typeof n === 'object' ? arr(n[name]) : [])
const one = (n: Node, name: string): Node => kids(n, name)[0]
const attr = (n: Node, name: string): string | undefined => {
  const v = n && typeof n === 'object' ? n[`@${name}`] : undefined
  return v == null ? undefined : String(v).trim() || undefined
}

/** All the text inside an element, attributes left out. */
export function text(n: Node): string {
  if (n == null) return ''
  if (typeof n !== 'object') return String(n).replace(/\s+/g, ' ').trim()
  if (Array.isArray(n)) return n.map(text).filter(Boolean).join(' ').trim()
  const parts: string[] = []
  for (const [k, v] of Object.entries(n)) {
    if (k.startsWith('@')) continue
    // A label ("1", "a") isn't part of the title or the affiliation.
    if (k === 'label') continue
    parts.push(text(v))
  }
  return parts.filter(Boolean).join(' ').replace(/\s+/g, ' ').trim()
}
const opt = (s: string | undefined): string | undefined => (s && s.trim() ? s.trim() : undefined)
const t1 = (n: Node, name: string) => opt(text(one(n, name)))
const int = (s: string | undefined): number | undefined => {
  const v = s ? parseInt(s, 10) : NaN
  return Number.isFinite(v) ? v : undefined
}

/** Elements a path finds: "a/b", "a/@id". */
export function select(n: Node, path: string): Node[] {
  let cur: Node[] = [n]
  for (const seg of path.split('/').filter(Boolean)) {
    if (seg.startsWith('@')) return cur.map(c => attr(c, seg.slice(1))).filter(v => v != null)
    cur = cur.flatMap(c => kids(c, seg))
  }
  return cur
}
const val = (n: Node, path?: string): string | undefined => (path ? opt(text(select(n, path)[0])) : undefined)

/** Elements with this name anywhere in the first few levels (a JATS file
 *  holds one article, or a wrapper of many). */
function findAll(n: Node, name: string, depth = 3): Node[] {
  if (!n || typeof n !== 'object' || depth < 0) return []
  if (n[name]) return arr(n[name])
  return Object.entries(n).filter(([k]) => !k.startsWith('@')).flatMap(([, v]) => arr(v).flatMap(c => findAll(c, name, depth - 1)))
}

// ── Normalising ─────────────────────────────────────────

export const normDoi = (s?: string) => opt(s?.replace(/^\s*(https?:\/\/(dx\.)?doi\.org\/|doi:)/i, ''))
export const normIsbn = (s?: string) => opt(s?.replace(/[^0-9Xx]/g, '').toUpperCase())
export const normOrcid = (s?: string) => s?.match(/\d{4}-\d{4}-\d{4}-\d{3}[\dX]/)?.[0]
const normEmail = (s?: string) => {
  const e = s?.trim().replace(/^mailto:/i, '')
  return e && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) ? e.toLowerCase() : undefined
}
const isoDate = (y?: string, m?: string, d?: string) => {
  const year = int(y)
  if (!year) return undefined
  const mm = String(int(m) ?? 1).padStart(2, '0'), dd = String(int(d) ?? 1).padStart(2, '0')
  return `${year}-${mm}-${dd}`
}

function contributor(p: {
  name?: string; given?: string; surname?: string; email?: string; orcid?: string; affiliation?: string; role: ContributorRole; lead?: boolean
}): ImportContributor | null {
  const name = opt(p.name) ?? opt([p.given, p.surname].filter(Boolean).join(' '))
  if (!name) return null
  return {
    name, role: p.role, lead: Boolean(p.lead), account: 'none',
    ...(normEmail(p.email) ? { email: normEmail(p.email) } : {}),
    ...(normOrcid(p.orcid) ? { orcid: normOrcid(p.orcid) } : {}),
    ...(opt(p.affiliation) ? { affiliation: opt(p.affiliation)!.slice(0, 500) } : {}),
  }
}

/** Someone leads (holds the submission): the marked one, else the first
 *  author, else the first editor. */
function withLead(list: ImportContributor[], prefer: ContributorRole[] = ['author', 'editor', 'volume-editor']): ImportContributor[] {
  if (list.some(c => c.lead)) return list
  for (const role of prefer) {
    const i = list.findIndex(c => c.role === role)
    if (i >= 0) return list.map((c, j) => (j === i ? { ...c, lead: true } : c))
  }
  return list
}

/** Where an item starts: published work as published; a collection still
 *  taking parts at the stage it takes them; anything else where a
 *  submission arrives (SUBMITTED, a proposal's review). */
export function defaultStatus(key: WorkflowKey, published: boolean): SubmissionStatus {
  if (published) return 'PUBLISHED'
  const def = workflowFor(key)
  if (def.children) return def.children.waitAt
  return movesFrom(def, def.initial, 'submit')[0]?.to ?? def.initial
}

function item(p: Omit<ImportItem, 'status' | 'keywords' | 'contributors' | 'extra' | 'children'> & {
  published: boolean; keywords?: string[]; contributors?: ImportContributor[]; extra?: ImportItem['extra']; children?: ImportItem[]
}): ImportItem {
  const { published, ...rest } = p
  return {
    ...rest,
    title: rest.title.slice(0, 1000),
    abstract: rest.abstract?.slice(0, 20000),
    status: defaultStatus(rest.workflowKey, published),
    keywords: (p.keywords ?? []).filter(Boolean).slice(0, 50),
    contributors: withLead(p.contributors ?? []),
    extra: p.extra ?? {},
    children: p.children ?? [],
  }
}

const empty = (source: ImportSource, type: ImportStructure['publication']['type']): ImportStructure =>
  ({ source, publication: { type }, issues: [], items: [], warnings: [] })

// ── JATS ────────────────────────────────────────────────

const JATS_ROLE: Record<string, ContributorRole> = { author: 'author', editor: 'editor', translator: 'translator', illustrator: 'illustrator' }

/** JATS/BITS contrib-groups: names, emails (also through the
 *  corresponding-author note), ORCID, affiliations (inline or by id). */
function jatsContribs(meta: Node): ImportContributor[] {
  const affs = new Map<string, string>()
  for (const a of [...kids(meta, 'aff'), ...kids(meta, 'contrib-group').flatMap(g => kids(g, 'aff'))]) {
    const id = attr(a, 'id')
    if (id) affs.set(id, text(a))
  }
  const corresp = new Map<string, string>()
  for (const c of kids(one(meta, 'author-notes'), 'corresp')) {
    const id = attr(c, 'id'), email = t1(c, 'email')
    if (id && email) corresp.set(id, email)
  }
  const out: ImportContributor[] = []
  for (const g of kids(meta, 'contrib-group')) {
    for (const c of kids(g, 'contrib')) {
      const nm = one(c, 'name')
      const xrefs = kids(c, 'xref')
      const affRef = xrefs.find(x => attr(x, 'ref-type') === 'aff')
      const corrRef = xrefs.find(x => attr(x, 'ref-type') === 'corresp')
      const orcid = kids(c, 'contrib-id').find(x => (attr(x, 'contrib-id-type') ?? '').toLowerCase() === 'orcid')
      const con = contributor({
        name: nm ? undefined : t1(c, 'string-name') ?? t1(c, 'collab'),
        given: nm ? t1(nm, 'given-names') : undefined,
        surname: nm ? t1(nm, 'surname') : undefined,
        email: t1(c, 'email') ?? (corrRef ? corresp.get(attr(corrRef, 'rid') ?? '') : undefined),
        orcid: text(orcid),
        affiliation: t1(c, 'aff') ?? (affRef ? affs.get((attr(affRef, 'rid') ?? '').split(' ')[0]) : undefined),
        role: JATS_ROLE[attr(c, 'contrib-type') ?? 'author'] ?? 'other',
        lead: attr(c, 'corresp') === 'yes' || Boolean(corrRef),
      })
      if (con) out.push(con)
    }
  }
  return out
}
const jatsKeywords = (meta: Node) => kids(meta, 'kwd-group').flatMap(g => kids(g, 'kwd')).map(text).filter(Boolean)
function jatsPubDate(meta: Node): string | undefined {
  const d = kids(meta, 'pub-date')
  const pick = d.find(x => ['epub', 'ppub', 'pub', 'collection'].includes(attr(x, 'pub-type') ?? attr(x, 'date-type') ?? '')) ?? d[0]
  return pick ? isoDate(t1(pick, 'year'), t1(pick, 'month'), t1(pick, 'day')) : undefined
}

export function readJats(doc: Node): ImportStructure {
  const s = empty('jats', 'JOURNAL')
  const articles = findAll(doc, 'article')
  if (!articles.length) s.warnings.push('No <article> found in this JATS file.')
  const issues = new Map<string, ImportIssue>()
  const inIssue = new Map<string, number>()
  articles.forEach((a, i) => {
    const front = one(a, 'front'), jm = one(front, 'journal-meta'), am = one(front, 'article-meta')
    if (!am) { s.warnings.push(`Article ${i + 1} has no <article-meta>; skipped.`); return }
    s.publication.title ??= t1(one(jm, 'journal-title-group'), 'journal-title') ?? t1(jm, 'journal-title')
    s.publication.issn ??= t1(jm, 'issn')
    s.publication.publisherName ??= t1(one(jm, 'publisher'), 'publisher-name')
    const ids = kids(am, 'article-id')
    const doi = normDoi(text(ids.find(x => attr(x, 'pub-id-type') === 'doi')))
    const title = t1(one(am, 'title-group'), 'article-title')
    if (!title) { s.warnings.push(`Article ${i + 1} has no title; skipped.`); return }
    const published = jatsPubDate(am)
    const volume = int(t1(am, 'volume')), number = int(t1(am, 'issue'))
    const issueTitle = t1(am, 'issue-title')
    const year = int(published?.slice(0, 4))
    let issueRef: string | undefined
    if (year && (volume || number)) {
      issueRef = `${volume ?? ''}/${number ?? ''}/${year}`
      if (!issues.has(issueRef)) issues.set(issueRef, { ref: issueRef, volume, number, year, title: issueTitle, isSpecial: Boolean(issueTitle), publishedAt: published })
    }
    const order = issueRef ? (inIssue.get(issueRef) ?? 0) + 1 : undefined
    if (issueRef) inIssue.set(issueRef, order!)
    s.items.push(item({
      ref: doi ?? opt(text(ids.find(x => attr(x, 'pub-id-type') === 'publisher-id'))) ?? `jats:${title}`,
      workflowKey: issueTitle ? 'special-issue-article' : 'journal-article',
      published: Boolean(published),
      title, subtitle: t1(one(am, 'title-group'), 'subtitle'),
      abstract: opt(text(kids(am, 'abstract').find(x => !attr(x, 'abstract-type')) ?? kids(am, 'abstract')[0])),
      keywords: jatsKeywords(am), doi, order, issueRef, publishedAt: published,
      contributors: jatsContribs(am),
      extra: { articleType: attr(a, 'article-type') ?? null, firstPage: t1(am, 'fpage') ?? null, elocation: t1(am, 'elocation-id') ?? null },
    }))
  })
  s.issues = [...issues.values()]
  return s
}

// ── BITS ────────────────────────────────────────────────

const ENTRY_PART_TYPES = ['entry', 'reference-entry', 'dictionary-entry', 'encyclopedia-entry']

export function readBits(doc: Node): ImportStructure {
  const s = empty('bits', 'BOOK')
  const books = findAll(doc, 'book')
  if (!books.length) s.warnings.push('No <book> found in this BITS file.')
  books.forEach((b, i) => {
    const bm = one(b, 'book-meta')
    const title = t1(one(bm, 'book-title-group'), 'book-title')
    if (!title) { s.warnings.push(`Book ${i + 1} has no title; skipped.`); return }
    s.publication.publisherName ??= t1(one(bm, 'publisher'), 'publisher-name')
    const doi = normDoi(text(kids(bm, 'book-id').find(x => attr(x, 'book-id-type') === 'doi')))
    const isbn = normIsbn(text(kids(bm, 'isbn')[0]))
    const cm = one(b, 'collection-meta') ?? one(bm, 'collection-meta')
    const collection = cm ? t1(one(cm, 'title-group'), 'title') : undefined
    const collectionType = (attr(cm, 'collection-type') ?? '').toLowerCase()
    const volumeNumber = cm ? t1(one(cm, 'volume-in-collection'), 'volume-number') : undefined
    const published = jatsPubDate(bm)

    // Its parts: chapters (inside parts, if any), or entries.
    const parts: Array<{ node: Node; type: string; part?: string }> = []
    const walk = (n: Node, part?: string) => {
      for (const p of kids(n, 'book-part')) {
        const type = (attr(p, 'book-part-type') ?? 'chapter').toLowerCase()
        if (type === 'part') walk(one(p, 'body') ?? p, t1(one(one(p, 'book-part-meta'), 'title-group'), 'title'))
        else parts.push({ node: p, type, part })
      }
    }
    walk(one(b, 'book-body'))
    const bookContribs = jatsContribs(bm)
    const entries = parts.some(p => ENTRY_PART_TYPES.includes(p.type))
    const partsHaveAuthors = parts.some(p => jatsContribs(one(p.node, 'book-part-meta')).length > 0)
    const edited = bookContribs.some(c => c.role === 'editor') && !bookContribs.some(c => c.role === 'author')
    const key: WorkflowKey = entries ? 'reference-work' : (edited || partsHaveAuthors) ? 'edited-volume' : 'book'
    const childKey: WorkflowKey = entries ? 'reference-entry' : 'chapter'
    const ownParts = key !== 'book'

    s.items.push(item({
      ref: isbn ?? doi ?? opt(text(kids(bm, 'book-id')[0])) ?? `bits:${title}`,
      workflowKey: key, published: Boolean(published),
      title, subtitle: t1(one(bm, 'book-title-group'), 'subtitle'),
      abstract: opt(text(kids(bm, 'abstract')[0])), keywords: jatsKeywords(bm), doi, isbn, publishedAt: published,
      contributors: bookContribs,
      extra: {
        edition: t1(bm, 'edition') ?? null, series: collectionType.includes('set') ? null : collection ?? null,
        ...(collectionType.includes('set') && collection ? { setTitle: collection, setVolume: volumeNumber ?? null } : {}),
        // A monograph's chapters aren't separate submissions: kept as its outline.
        ...(ownParts ? {} : { contents: parts.map(p => t1(one(one(p.node, 'book-part-meta'), 'title-group'), 'title') ?? '').filter(Boolean) }),
      },
      children: ownParts ? parts.map((p, j) => {
        const meta = one(p.node, 'book-part-meta')
        const ptitle = t1(one(meta, 'title-group'), 'title') ?? `Part ${j + 1}`
        const pdoi = normDoi(text(kids(meta, 'book-part-id').find(x => attr(x, 'book-part-id-type') === 'doi')))
        return item({
          ref: pdoi ?? opt(attr(p.node, 'id')) ?? `${isbn ?? doi ?? title}#${j + 1}`,
          workflowKey: childKey, published: Boolean(published), title: ptitle,
          abstract: opt(text(kids(meta, 'abstract')[0])), keywords: jatsKeywords(meta), doi: pdoi, order: j + 1,
          contributors: jatsContribs(meta), publishedAt: published,
          extra: { part: p.part ?? null },
        })
      }) : [],
    }))
  })
  return s
}

// ── Crossref deposit ────────────────────────────────────

const CROSSREF_ROLE: Record<string, ContributorRole> = { author: 'author', editor: 'editor', chair: 'editor', translator: 'translator' }

function crossrefContribs(n: Node): ImportContributor[] {
  const c = one(n, 'contributors')
  const people = [...kids(c, 'person_name'), ...kids(c, 'organization')]
  return people.map(p => {
    const aff = t1(p, 'affiliation') ?? t1(one(one(p, 'affiliations'), 'institution'), 'institution_name')
    return contributor({
      name: typeof p === 'string' ? p : (one(p, 'surname') ? undefined : text(p)),
      given: t1(p, 'given_name'), surname: t1(p, 'surname'),
      orcid: t1(p, 'ORCID'), affiliation: aff,
      role: CROSSREF_ROLE[attr(p, 'contributor_role') ?? 'author'] ?? 'other',
      lead: attr(p, 'sequence') === 'first',
    })
  }).filter((x): x is ImportContributor => Boolean(x))
}
const crossrefDate = (n: Node) => {
  const d = kids(n, 'publication_date')
  const pick = d.find(x => attr(x, 'media_type') === 'online') ?? d[0]
  return pick ? isoDate(t1(pick, 'year'), t1(pick, 'month'), t1(pick, 'day')) : undefined
}
const crossrefTitle = (n: Node) => t1(one(n, 'titles'), 'title')
const crossrefDoi = (n: Node) => normDoi(t1(one(n, 'doi_data'), 'doi'))

export function readCrossref(doc: Node): ImportStructure {
  const body = one(one(doc, 'doi_batch'), 'body')
  const journals = kids(body, 'journal'), books = kids(body, 'book')
  const s = empty('crossref', journals.length ? 'JOURNAL' : 'BOOK')
  if (!journals.length && !books.length) s.warnings.push('This Crossref file has no journals or books (conference papers and datasets are not imported yet).')
  if (journals.length && books.length) s.warnings.push('This file has both journal articles and books; only the journal articles are imported into a journal.')
  s.publication.publisherName = t1(one(one(doc, 'doi_batch'), 'head'), 'registrant')
  const issues = new Map<string, ImportIssue>()

  // Everything in a deposit has its DOI registered: it is published.
  for (const j of journals) {
    const jm = one(j, 'journal_metadata'), ji = one(j, 'journal_issue')
    s.publication.title ??= t1(jm, 'full_title')
    s.publication.issn ??= t1(jm, 'issn')
    const year = int(t1(one(ji, 'publication_date'), 'year'))
    const volume = int(t1(one(ji, 'journal_volume'), 'volume')), number = int(t1(ji, 'issue'))
    const special = t1(ji, 'special_numbering')
    let issueRef: string | undefined
    if (ji && year) {
      issueRef = `${volume ?? ''}/${number ?? ''}/${year}`
      if (!issues.has(issueRef)) issues.set(issueRef, { ref: issueRef, volume, number, year, title: special, isSpecial: Boolean(special), publishedAt: crossrefDate(ji) })
    }
    kids(j, 'journal_article').forEach((a, i) => {
      const title = crossrefTitle(a)
      if (!title) { s.warnings.push('An article without a title was skipped.'); return }
      const doi = crossrefDoi(a), when = crossrefDate(a) ?? issues.get(issueRef ?? '')?.publishedAt
      s.items.push(item({
        ref: doi ?? `crossref:${title}`, workflowKey: special ? 'special-issue-article' : 'journal-article', published: true,
        title, subtitle: t1(one(a, 'titles'), 'subtitle'), abstract: opt(text(one(a, 'abstract'))),
        doi, issueRef, order: i + 1, publishedAt: when, contributors: crossrefContribs(a),
        extra: { firstPage: t1(one(a, 'pages'), 'first_page') ?? null },
      }))
    })
  }
  if (journals.length) { s.issues = [...issues.values()]; return s }

  for (const b of books) {
    const type = attr(b, 'book_type') ?? 'monograph'
    const meta = one(b, 'book_metadata') ?? one(b, 'book_series_metadata') ?? one(b, 'book_set_metadata')
    const title = crossrefTitle(meta)
    if (!title) { s.warnings.push('A book without a title was skipped.'); continue }
    s.publication.publisherName ??= t1(one(meta, 'publisher'), 'publisher_name')
    const key: WorkflowKey = type === 'edited_book' ? 'edited-volume' : type === 'reference' ? 'reference-work' : 'book'
    const isbn = normIsbn(text(kids(meta, 'isbn')[0])), doi = crossrefDoi(meta), when = crossrefDate(meta)
    const set = one(meta, 'set_metadata'), series = one(meta, 'series_metadata')
    const content = kids(b, 'content_item')
    const own = key !== 'book'
    s.items.push(item({
      ref: isbn ?? doi ?? `crossref:${title}`, workflowKey: key, published: true,
      title, subtitle: t1(one(meta, 'titles'), 'subtitle'), abstract: opt(text(one(meta, 'abstract'))),
      doi, isbn, publishedAt: when, contributors: crossrefContribs(meta),
      extra: {
        edition: t1(meta, 'edition_number') ?? null, series: series ? crossrefTitle(series) ?? null : null,
        ...(set ? { setTitle: crossrefTitle(set) ?? null, setVolume: t1(meta, 'volume') ?? t1(set, 'volume') ?? null } : {}),
        ...(own ? {} : { contents: content.map(crossrefTitle).filter((x): x is string => Boolean(x)) }),
      },
      children: own ? content.map((c, j) => {
        const ct = crossrefTitle(c) ?? `${attr(c, 'component_type') ?? 'Part'} ${j + 1}`
        const cdoi = crossrefDoi(c)
        return item({
          ref: cdoi ?? `${isbn ?? doi ?? title}#${j + 1}`, workflowKey: key === 'reference-work' ? 'reference-entry' : 'chapter',
          published: true, title: ct, doi: cdoi, order: int(t1(c, 'component_number')) ?? j + 1, publishedAt: when,
          abstract: opt(text(one(c, 'abstract'))), contributors: crossrefContribs(c), extra: {},
        })
      }) : [],
    }))
  }
  return s
}

// ── ONIX 3.0 (reference tags) ───────────────────────────

const ONIX_ROLE: Record<string, ContributorRole> = {
  A01: 'author', A02: 'author', B01: 'editor', B11: 'editor', B12: 'editor', B13: 'volume-editor', B09: 'series-editor',
  B06: 'translator', A12: 'illustrator', A23: 'foreword', A15: 'foreword',
}
// Code list 64: 02 forthcoming, 04 active, 06–08 sold out / out of print
// (published, all the same).
const ONIX_PUBLISHED = ['04', '06', '07', '08']

function onixTitle(n: Node, level = '01'): { title?: string; subtitle?: string; part?: string } {
  const details = kids(n, 'TitleDetail')
  const td = details.find(d => t1(d, 'TitleType') === '01') ?? details[0]
  const els = kids(td, 'TitleElement')
  const te = els.find(e => t1(e, 'TitleElementLevel') === level) ?? els[0]
  const title = t1(te, 'TitleText') ?? opt([t1(te, 'TitlePrefix'), t1(te, 'TitleWithoutPrefix')].filter(Boolean).join(' '))
  return { title, subtitle: t1(te, 'Subtitle'), part: t1(te, 'PartNumber') }
}
function onixContribs(n: Node): ImportContributor[] {
  return kids(n, 'Contributor')
    .sort((a, b) => (int(t1(a, 'SequenceNumber')) ?? 0) - (int(t1(b, 'SequenceNumber')) ?? 0))
    .map(c => contributor({
      name: t1(c, 'PersonName') ?? (t1(c, 'KeyNames') ? undefined : t1(c, 'CorporateName')),
      given: t1(c, 'NamesBeforeKey'), surname: t1(c, 'KeyNames'),
      orcid: text(one(kids(c, 'NameIdentifier').find(x => t1(x, 'NameIDType') === '21'), 'IDValue')),
      affiliation: t1(one(c, 'ProfessionalAffiliation'), 'Affiliation'),
      email: t1(one(c, 'ContributorContact') ?? {}, 'EmailAddress'),
      role: ONIX_ROLE[t1(c, 'ContributorRole') ?? ''] ?? 'other',
    }))
    .filter((x): x is ImportContributor => Boolean(x))
}
const onixId = (p: Node, type: string) => opt(text(one(kids(p, 'ProductIdentifier').find(x => t1(x, 'ProductIDType') === type), 'IDValue')))

export function readOnix(doc: Node): ImportStructure {
  const s = empty('onix', 'BOOK')
  if (doc?.ONIXmessage || doc?.onixmessage) {
    s.warnings.push('This ONIX file uses short tags; save it with reference tags (most ONIX tools can) and import again.')
    return s
  }
  const msg = one(doc, 'ONIXMessage')
  s.publication.publisherName = t1(one(one(msg, 'Header'), 'Sender'), 'SenderName')
  const products = kids(msg, 'Product')
  if (!products.length) s.warnings.push('No <Product> found in this ONIX file.')

  const byIsbn = new Map<string, ImportItem>()
  const includes = new Map<string, string[]>() // set ISBN → volume ISBNs
  for (const p of products) {
    const dd = one(p, 'DescriptiveDetail'), pd = one(p, 'PublishingDetail'), cd = one(p, 'CollateralDetail')
    const { title, subtitle } = onixTitle(dd)
    if (!title) { s.warnings.push(`Product ${t1(p, 'RecordReference') ?? ''} has no title; skipped.`); continue }
    const isbn = normIsbn(onixId(p, '15') ?? onixId(p, '03')), doi = normDoi(onixId(p, '06'))
    const contribs = onixContribs(dd)
    const subjects = kids(dd, 'Subject').map(x => ({ scheme: t1(x, 'SubjectSchemeIdentifier') ?? '', code: (t1(x, 'SubjectCode') ?? '').toUpperCase() }))
    const audience = [...kids(dd, 'AudienceCode').map(text), ...kids(dd, 'Audience').map(a => t1(a, 'AudienceCodeValue') ?? '')]
    const series = kids(dd, 'Collection').map(c => onixTitle(c, '02')).find(c => c.title)
    const related = kids(one(p, 'RelatedMaterial'), 'RelatedProduct')
    const included = related.filter(r => t1(r, 'ProductRelationCode') === '01')
      .map(r => normIsbn(text(one(kids(r, 'ProductIdentifier').find(x => ['15', '03'].includes(t1(x, 'ProductIDType') ?? '')), 'IDValue'))))
      .filter((x): x is string => Boolean(x))
    const isSet = included.length > 0 || ['10', '11'].includes(t1(dd, 'ProductComposition') ?? '')
    const has = (pred: (sb: { scheme: string; code: string }) => boolean) => subjects.some(pred)
    const fiction = has(x => x.scheme === '10' && x.code.startsWith('FIC')) || has(x => /^9[3-9]$/.test(x.scheme) && x.code.startsWith('F'))
    const reference = has(x => x.scheme === '10' && x.code.startsWith('REF')) || has(x => /^9[3-9]$/.test(x.scheme) && x.code.startsWith('GB'))
    const edited = contribs.some(c => c.role === 'editor' || c.role === 'volume-editor') && !contribs.some(c => c.role === 'author')
    const key: WorkflowKey = isSet ? 'multi-volume-set' : reference ? 'reference-work' : edited ? 'edited-volume'
      : fiction ? 'trade-fiction' : audience.some(a => ['04', '05'].includes(a)) ? 'textbook'
      : audience.includes('01') ? 'trade-nonfiction' : 'book'
    const pubDate = kids(pd, 'PublishingDate').find(d => t1(d, 'PublishingDateRole') === '01') ?? kids(pd, 'PublishingDate')[0]
    const date = t1(pubDate, 'Date')
    const publishedAt = date && /^\d{8}$/.test(date) ? `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}` : date && /^\d{4}$/.test(date) ? `${date}-01-01` : undefined
    const published = ONIX_PUBLISHED.includes(t1(pd, 'PublishingStatus') ?? '')
    s.publication.publisherName ??= t1(one(pd, 'Publisher'), 'PublisherName')

    // Chapters listed in the record: the parts of an edited volume or a
    // reference work; a monograph's outline.
    const content = kids(one(p, 'ContentDetail'), 'ContentItem')
    const own = key === 'edited-volume' || key === 'reference-work'
    const it = item({
      ref: isbn ?? doi ?? opt(t1(p, 'RecordReference')) ?? `onix:${title}`,
      workflowKey: key, published, title, subtitle, doi, isbn, publishedAt,
      abstract: opt(text(one(kids(cd, 'TextContent').find(x => ['03', '02'].includes(t1(x, 'TextType') ?? '')), 'Text'))),
      keywords: kids(dd, 'Subject').filter(x => t1(x, 'SubjectSchemeIdentifier') === '20').flatMap(x => (t1(x, 'SubjectHeadingText') ?? '').split(/[;,]/)).map(k => k.trim()).filter(Boolean),
      contributors: contribs,
      extra: {
        series: series?.title ?? null, seriesNumber: series?.part ?? null, edition: t1(dd, 'EditionNumber') ?? null,
        language: t1(one(dd, 'Language'), 'LanguageCode') ?? null, form: t1(dd, 'ProductForm') ?? null,
        subjects: subjects.map(x => `${x.scheme}:${x.code}`), recordReference: t1(p, 'RecordReference') ?? null,
        ...(own ? {} : { contents: content.map(c => onixTitle(c).title).filter((x): x is string => Boolean(x)) }),
      },
      children: own ? content.map((c, j) => item({
        ref: `${isbn ?? title}#${j + 1}`, workflowKey: key === 'reference-work' ? 'reference-entry' : 'chapter',
        published, title: onixTitle(c).title ?? `Chapter ${j + 1}`, order: int(t1(c, 'ComponentNumber')) ?? j + 1,
        contributors: onixContribs(c), publishedAt, extra: {},
      })) : [],
    })
    s.items.push(it)
    if (isbn) byIsbn.set(isbn, it)
    if (isbn && included.length) includes.set(isbn, included)
  }
  // A set holds the volumes it lists as included.
  for (const [setIsbn, vols] of includes) {
    const set = byIsbn.get(setIsbn)!
    for (const v of vols) {
      const vol = byIsbn.get(v)
      if (!vol || vol === set) continue
      if (!(workflowFor('multi-volume-set').children!.workflows as readonly string[]).includes(vol.workflowKey)) vol.workflowKey = 'book'
      set.children.push(vol)
      s.items = s.items.filter(x => x !== vol)
    }
  }
  return s
}

// ── A publisher's own XML ───────────────────────────────

function readLevel(n: Node, level: ImportMappingLevel, parentRef: string | null, warnings: string[]): ImportItem[] {
  return select(n, level.path).map((node, i) => {
    const f = level.fields
    const title = val(node, f.title)
    if (!title) { warnings.push(`An item at ${level.path} has no title; skipped.`); return null }
    const kind = val(node, f.kind)
    const key = (kind && level.kinds?.[kind]) || level.defaultWorkflow
    const doi = normDoi(val(node, f.doi)), isbn = normIsbn(val(node, f.isbn))
    const c = level.contributors
    const contributors = c ? select(node, c.path).map(p => contributor({
      name: val(p, c.name), given: val(p, c.givenName), surname: val(p, c.surname),
      email: val(p, c.email), orcid: val(p, c.orcid), affiliation: val(p, c.affiliation),
      role: (CONTRIBUTOR_ROLE_WORDS[(val(p, c.role) ?? 'author').toLowerCase()] ?? 'other'),
    })).filter((x): x is ImportContributor => Boolean(x)) : []
    const ref = opt(val(node, f.ref)) ?? doi ?? isbn ?? `${parentRef ? `${parentRef}#` : 'custom:'}${parentRef ? i + 1 : title}`
    const year = int(val(node, f.year))
    return item({
      ref, workflowKey: key, published: Boolean(val(node, f.published)),
      title, subtitle: val(node, f.subtitle), abstract: val(node, f.abstract),
      keywords: f.keywords ? select(node, f.keywords).map(text).filter(Boolean) : [],
      doi, isbn, order: int(val(node, f.order)) ?? (parentRef ? i + 1 : undefined),
      publishedAt: year ? `${year}-01-01` : undefined, contributors, extra: { kind: kind ?? null },
      children: level.children ? readLevel(node, level.children, ref, warnings) : [],
    })
  }).filter((x): x is ImportItem => Boolean(x))
}
const CONTRIBUTOR_ROLE_WORDS: Record<string, ContributorRole> = {
  author: 'author', writer: 'author', editor: 'editor', 'volume editor': 'volume-editor', 'volume-editor': 'volume-editor',
  'series editor': 'series-editor', 'series-editor': 'series-editor', translator: 'translator', illustrator: 'illustrator',
  foreword: 'foreword', preface: 'foreword',
}

export function readCustom(doc: Node, mapping: ImportMapping, type: ImportStructure['publication']['type']): ImportStructure {
  const s = empty('custom', type)
  s.publication.title = val(doc, mapping.publication.title)
  s.publication.issn = val(doc, mapping.publication.issn)
  s.publication.isbn = normIsbn(val(doc, mapping.publication.isbn))
  s.publication.publisherName = val(doc, mapping.publication.publisher)
  s.items = readLevel(doc, mapping.items, null, s.warnings)
  if (!s.items.length) s.warnings.push(`Nothing found at "${mapping.items.path}". Check the mapping's paths against the file.`)
  return s
}

// ── Detecting, merging, grouping ────────────────────────

export function detectSource(doc: Node): ImportSource | null {
  if (!doc || typeof doc !== 'object') return null
  if (doc.doi_batch) return 'crossref'
  if (doc.ONIXMessage || doc.ONIXmessage || doc.onixmessage) return 'onix'
  if (doc.article) return 'jats'
  if (doc.book) return 'bits'
  if (findAll(doc, 'article', 2).some(a => one(a, 'front'))) return 'jats'
  if (findAll(doc, 'book', 2).some(b => one(b, 'book-meta'))) return 'bits'
  return null
}

/** Volumes that name the same set become one multi-volume set. */
function groupSets(s: ImportStructure): void {
  const sets = new Map<string, ImportItem>()
  for (const it of [...s.items]) {
    const title = typeof it.extra.setTitle === 'string' ? it.extra.setTitle : null
    if (!title) continue
    let set = sets.get(title)
    if (!set) {
      set = item({ ref: `set:${title}`, workflowKey: 'multi-volume-set', published: false, title, extra: {}, contributors: [] })
      sets.set(title, set)
      s.items.push(set)
    }
    if (!(workflowFor('multi-volume-set').children!.workflows as readonly string[]).includes(it.workflowKey)) it.workflowKey = 'book'
    it.order = int(String(it.extra.setVolume ?? '')) ?? set.children.length + 1
    set.children.push(it)
    s.items = s.items.filter(x => x !== it)
  }
  for (const set of sets.values()) {
    set.children.sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
    if (set.children.every(c => c.status === 'PUBLISHED')) set.status = 'PUBLISHED'
  }
}

/** Parts of published work are published too. */
function publishParts(items: ImportItem[], parentPublished = false): void {
  for (const it of items) {
    if (parentPublished) it.status = 'PUBLISHED'
    publishParts(it.children, it.status === 'PUBLISHED')
  }
}

export type ImportFile = { name: string; content: string }

/** Read the files into one structure. Throws only on unreadable XML. */
export function readStructure(files: ImportFile[], opts: {
  source?: ImportSource; mapping?: ImportMapping; publicationType: ImportStructure['publication']['type']
}): ImportStructure {
  const out = empty(opts.source ?? 'jats', opts.publicationType)
  let first = true
  for (const f of files) {
    let doc: Node
    try { doc = parseXml(f.content) } catch (err) {
      out.warnings.push(`${f.name}: not readable XML (${err instanceof Error ? err.message : 'parse error'}).`)
      continue
    }
    const source = opts.source ?? (opts.mapping ? 'custom' : detectSource(doc))
    if (!source) { out.warnings.push(`${f.name}: not JATS, BITS, Crossref or ONIX. Use your own field mapping for this file.`); continue }
    if (source === 'custom' && !opts.mapping) { out.warnings.push(`${f.name}: choose or write a field mapping for your own XML.`); continue }
    const s = source === 'jats' ? readJats(doc) : source === 'bits' ? readBits(doc) : source === 'crossref' ? readCrossref(doc)
      : source === 'onix' ? readOnix(doc) : readCustom(doc, opts.mapping!, opts.publicationType)
    if (first) { out.source = source; out.publication = { ...s.publication, type: s.publication.type ?? opts.publicationType }; first = false }
    else for (const [k, v] of Object.entries(s.publication)) if (v && !(out.publication as Record<string, unknown>)[k]) (out.publication as Record<string, unknown>)[k] = v
    const seenIssues = new Set(out.issues.map(i => i.ref))
    out.issues.push(...s.issues.filter(i => !seenIssues.has(i.ref)))
    out.items.push(...s.items)
    out.warnings.push(...s.warnings.map(w => (files.length > 1 ? `${f.name}: ${w}` : w)))
  }
  groupSets(out)
  publishParts(out.items)
  // Two items with one ref in the same import would overwrite each other.
  const refs = new Map<string, number>()
  const count = (list: ImportItem[]) => list.forEach(i => { refs.set(i.ref, (refs.get(i.ref) ?? 0) + 1); count(i.children) })
  count(out.items)
  for (const [ref, n] of refs) if (n > 1) out.warnings.push(`"${ref}" appears ${n} times; only the last one is kept.`)
  return out
}
