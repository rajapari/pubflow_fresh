// ── Reference validator (Stage 1) ────────────────────────
// Looks every reference up in Crossref: does the DOI exist, does it lead to
// the work being cited, has that work been retracted (Crossref carries the
// Retraction Watch data), is there a DOI the author left out? Also matches
// numbered in-text citations against the list.
//
// Advisory. "Not found" is not "fake": books, reports, theses and websites
// are often missing from Crossref, so those only ask a person to look.
import { prisma } from '../lib/prisma.js'
import { manuscriptParagraphs, UnreadableManuscript, type Paragraph } from '../lib/manuscript-text.js'

const CROSSREF = process.env.CROSSREF_API_URL ?? 'https://api.crossref.org'
const MAX_REFERENCES = 200
const AT_ONCE = 3

const START = /^(?:[\dIVX]+(?:\.\d+)*[.)]?\s+)?(references|bibliography|works cited|literature cited|reference list)\s*:?$/i
const END = /^(?:[\dIVX]+(?:\.\d+)*[.)]?\s+)?(appendix|appendices|supplementary|supporting information|acknowledge?ments?|funding|author contributions?|(?:figure|table) (?:legends?|captions?)|figures|tables|conflicts? of interest|competing interests?|data availability)\b/i
const DOI = /\b10\.\d{4,9}\/[^\s"<>]+/i

export interface Reference { n: number; text: string; doi?: string }

const trimDoi = (doi: string) => {
  let d = doi.replace(/[.,;:]+$/, '')
  // "(doi:10.1000/x)" — drop a closing bracket the DOI itself doesn't open.
  while (/[)\]]$/.test(d) && (d.match(/[([]/g)?.length ?? 0) < (d.match(/[)\]]/g)?.length ?? 0)) d = d.slice(0, -1).replace(/[.,;:]+$/, '')
  return d
}

/** The reference list, and the text before it. */
export function extractReferences(paragraphs: Paragraph[]): { references: Reference[]; body: string } {
  let start = -1
  paragraphs.forEach((p, i) => { if (START.test(p.text)) start = i })
  if (start < 0) return { references: [], body: '' }

  const references: Reference[] = []
  for (const p of paragraphs.slice(start + 1)) {
    if (/^heading/i.test(p.style) || (p.text.length < 80 && END.test(p.text))) break
    if (p.text.length < 20) continue
    const text = p.text.replace(/^\s*(?:\[\d{1,3}\]|\(\d{1,3}\)|\d{1,3}[.)])\s*/, '')
    const doi = text.match(DOI)?.[0]
    references.push({ n: references.length + 1, text: text.slice(0, 1000), ...(doi ? { doi: trimDoi(doi) } : {}) })
  }
  return { references, body: paragraphs.slice(0, start).map(p => p.text).join('\n') }
}

/** Numbers cited as [1], [2,3], [4–6]. Empty unless the paper clearly cites that way. */
export function citedNumbers(body: string): Set<number> {
  const cited = new Set<number>()
  for (const m of body.matchAll(/\[(\d{1,3}(?:\s*[,;–—-]\s*\d{1,3})*)\]/g)) {
    for (const part of m[1]!.split(/[,;]/)) {
      const [a, b] = part.split(/[–—-]/).map(Number)
      if (!a) continue // [0] and [0,1] are maths, not citations
      for (let i = a; i <= Math.min(b || a, a + 50); i++) cited.add(i)
    }
  }
  return cited.size >= 3 ? cited : new Set()
}

interface Work {
  DOI: string; title?: string[]; author?: Array<{ family?: string; name?: string }>
  issued?: { 'date-parts'?: number[][] }; 'updated-by'?: Array<{ type?: string; DOI?: string }>
}

const words = (s: string) => new Set(s.normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/<[^>]+>/g, ' ')
  .toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(w => w.length > 2))
const workTitle = (w: Work) => (w.title?.[0] ?? '').replace(/^(retracted|withdrawn)(\s+article)?\s*:\s*/i, '')

/** How much of a work's title appears in the reference, 0–1. */
export function titleMatch(title: string, reference: string): number {
  const t = words(title), r = words(reference)
  return t.size ? [...t].filter(w => r.has(w)).length / t.size : 0
}

/** Is this search result really the work being cited? */
function isSameWork(w: Work, reference: string): boolean {
  if (words(workTitle(w)).size < 3 || titleMatch(workTitle(w), reference) < 0.85) return false
  const year = w.issued?.['date-parts']?.[0]?.[0]
  if (year && ![year - 1, year, year + 1].some(y => reference.includes(String(y)))) return false
  const family = w.author?.[0]?.family ?? w.author?.[0]?.name
  return !family || [...words(family)].every(f => words(reference).has(f))
}

const RETRACTED = new Set(['retraction', 'removal', 'withdrawal'])
const retraction = (w: Work) => w['updated-by']?.find(u => RETRACTED.has(u.type ?? ''))

/** null = Crossref doesn't have it. Throws when Crossref can't be asked. */
async function ask<T>(path: string): Promise<T | null> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`${CROSSREF}${path}`, {
      headers: { 'user-agent': 'ReferenceCheck/1.0' }, signal: AbortSignal.timeout(20_000),
    })
    if (res.status === 404) return null
    if ((res.status === 429 || res.status >= 500) && attempt < 2) {
      await new Promise(r => setTimeout(r, 1500 * (attempt + 1)))
      continue
    }
    if (!res.ok) throw new Error(`Crossref answered ${res.status}`)
    return (await res.json() as { message: T }).message
  }
}

/** Does the DOI exist with another agency (DataCite for datasets, …)? */
async function doiExists(doi: string): Promise<boolean> {
  const res = await fetch(`https://doi.org/api/handles/${encodeURI(doi)}`, { signal: AbortSignal.timeout(15_000) })
  const { responseCode } = await res.json() as { responseCode?: number }
  return responseCode === 1
}

export type ReferenceResult = 'ok' | 'retracted' | 'bad-doi' | 'mismatch' | 'doi-found' | 'not-found' | 'unchecked'
export interface CheckedReference extends Reference { result: ReferenceResult; note?: string; suggestedDoi?: string }

export async function checkReference(ref: Reference): Promise<CheckedReference> {
  try {
    if (ref.doi) {
      const work = await ask<Work>(`/works/${encodeURIComponent(ref.doi)}`)
      if (!work) {
        if (await doiExists(ref.doi)) return { ...ref, result: 'ok' }
        return { ...ref, result: 'bad-doi', note: 'This DOI does not exist' }
      }
      if (retraction(work)) return { ...ref, result: 'retracted', note: `Retracted: "${workTitle(work)}"` }
      const title = workTitle(work)
      if (words(title).size >= 3 && titleMatch(title, ref.text) < 0.5)
        return { ...ref, result: 'mismatch', note: `The DOI leads to a different work: "${title}"` }
      return { ...ref, result: 'ok' }
    }

    const found = await ask<{ items?: Work[] }>(`/works?rows=5&query.bibliographic=${encodeURIComponent(ref.text.slice(0, 400))}`)
    const work = found?.items?.find(w => isSameWork(w, ref.text))
    if (!work) return { ...ref, result: 'not-found', note: 'Not found in Crossref. It may be a book, report or website; please check it.' }
    if (retraction(work)) return { ...ref, result: 'retracted', suggestedDoi: work.DOI, note: `Retracted: "${workTitle(work)}"` }
    return { ...ref, result: 'doi-found', suggestedDoi: work.DOI }
  } catch (err) {
    return { ...ref, result: 'unchecked', note: err instanceof Error ? err.message : String(err) }
  }
}

export async function runReferences(submissionId: string): Promise<Record<string, unknown>> {
  if (process.env.REFERENCE_CHECK === 'off') return { status: 'skipped', reason: 'Reference checking is switched off' }
  const ms = await prisma.manuscript.findFirst({
    where: { submissionId, isLatest: true }, orderBy: { uploadedAt: 'desc' },
  })
  if (!ms) return { status: 'skipped', reason: 'No manuscript uploaded yet' }

  let paragraphs: Paragraph[]
  try {
    paragraphs = await manuscriptParagraphs(ms)
  } catch (err) {
    return err instanceof UnreadableManuscript
      ? { status: 'skipped', reason: err.message }
      : { status: 'error', error: String(err) }
  }
  const { references, body } = extractReferences(paragraphs)
  if (!references.length) return { status: 'skipped', reason: 'No reference list was found in the manuscript' }

  const queue = references.slice(0, MAX_REFERENCES)
  const checked: CheckedReference[] = []
  await Promise.all(Array.from({ length: AT_ONCE }, async () => {
    for (let ref = queue.shift(); ref; ref = queue.shift()) checked.push(await checkReference(ref))
  }))
  checked.sort((a, b) => a.n - b.n)

  const counts: Partial<Record<ReferenceResult, number>> = {}
  for (const r of checked) counts[r.result] = (counts[r.result] ?? 0) + 1
  if (counts.unchecked === checked.length)
    return { status: 'error', error: `Crossref could not be reached: ${checked[0]!.note}` }

  // Papers citing by author and year leave `cited` empty, and skip this.
  const cited = citedNumbers(body)
  const missing = [...cited].filter(n => n > references.length).sort((a, b) => a - b)
  const uncited = cited.size ? references.map(r => r.n).filter(n => !cited.has(n)) : []

  const problems = counts.retracted || counts['bad-doi']
  const warnings = counts.mismatch || counts['not-found'] || counts.unchecked || missing.length || uncited.length
  return {
    status: problems ? 'fail' : warnings ? 'warn' : 'pass',
    version: ms.version,
    total: references.length,
    ...(references.length > checked.length ? { notChecked: references.length - checked.length } : {}),
    counts, missingReferences: missing, uncitedReferences: uncited,
    references: checked,
  }
}
