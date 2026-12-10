// ── Figure permissions (Stage 1 and revisions) ───────────
// Finds figures and tables that look as if they came from somewhere else
// (the caption says "adapted from…", or the picture file names an owner or
// a stock library), so nobody discovers it after publication. A person
// marks each one as cleared; re-running keeps those decisions.
import { createHash } from 'node:crypto'
import { prisma } from '../lib/prisma.js'
import { downloadFromMinio } from '../lib/storage.js'
import { manuscriptParagraphs, UnreadableManuscript } from '../lib/manuscript-text.js'
import { RASTER_MIME_TYPES } from '@pubflow/types'

const CAPTION = /^(?:supplementary\s+)?(fig(?:ure)?s?\.?|tables?|plates?|box|scheme|map)\s*([A-Z]?\d{1,3}[a-z]?)\b/i

const BORROWED = [
  /\b(?:adapted|reproduced|reprinted|redrawn|modified|taken|borrowed|republished|extracted|copied)\s+(?:with (?:kind )?permission\s+)?(?:from|after)\b/i,
  /\b(?:reproduced|reprinted|republished|used) with (?:kind )?permission\b/i,
  // Names are capitalised, so these are too.
  /\b(?:[Ii]mage|[Pp]hoto|[Pp]hotograph|[Cc]redits?)\s*(?:by|from|:)\s*\p{Lu}|\b[Ss]ources?:\s*\p{Lu}|\b[Cc]ourtesy of\b/u,
  /(?:©|\([Cc]\)\s*\d{4}|\b[Cc]opyright)\s*(?:\d{4}|\p{Lu})/u,
]
// "Source: authors' own" and "data from our survey" are nobody else's.
const OWN = /\b(?:source|courtesy of|credits?|by|©)\s*:?\s*(?:the\s+)?(?:authors?|own|ours?|this (?:study|work|paper))\b|\bauthors?['’]?s?['’]? own\b/i
const SERVICES: Array<[RegExp, string]> = [
  [/\bbiorender\b/i, 'BioRender needs a publication licence for each figure.'],
  [/\b(?:shutterstock|getty ?images|istock|adobe stock|alamy|depositphotos|dreamstime)\b/i, 'Stock pictures need a licence that covers publication.'],
  [/\bgoogle (?:maps?|earth)\b/i, 'Google Maps and Earth pictures must show Google’s attribution and follow its terms.'],
  [/\b(?:wikipedia|wikimedia|flickr|pixabay|unsplash|pinterest)\b/i, 'Check the licence of this web picture and credit it as it requires.'],
]
const STATED = /\b(?:with (?:kind |the )?permission|permission (?:was )?(?:obtained|granted)|licen[cs]ed under|under (?:a )?(?:the )?(?:CC|creative commons)|CC[ -]BY|public domain|CC0)\b/i

export interface PermissionItem {
  key: string; label: string; text: string
  state: 'needed' | 'stated'
  reason: string
  cleared?: { by: string; at: string; note?: string }
}

/** Does this caption describe someone else's figure? */
export function captionPermission(text: string): { state: 'needed' | 'stated'; reason: string } | null {
  const service = SERVICES.find(([re]) => re.test(text))
  const borrowed = BORROWED.some(re => re.test(text)) && !OWN.test(text)
  if (!service && !borrowed) return null
  const stated = STATED.test(text)
  return {
    state: stated ? 'stated' : 'needed',
    reason: service ? service[1]
      : stated ? 'The caption says permission was given. Keep a copy of it.'
      : 'The caption names another source but not a permission or licence.',
  }
}

const key = (s: string) => createHash('sha256').update(s.toLowerCase().replace(/\s+/g, ' ')).digest('hex').slice(0, 16)

export async function runPermissions(submissionId: string): Promise<Record<string, unknown>> {
  const sub = await prisma.submission.findUniqueOrThrow({
    where: { id: submissionId },
    select: {
      permissionsReport: true,
      manuscripts: { where: { isLatest: true }, take: 1 },
      assets: {
        where: { assetType: { in: ['FIGURE', 'TABLE', 'GRAPHICAL_ABSTRACT', 'COVER'] } },
        select: { id: true, filename: true, figureLabel: true, caption: true, mimeType: true, minioKey: true, fileSizeBytes: true },
        take: 60,
      },
    },
  })

  const found = new Map<string, PermissionItem>()
  const add = (item: Omit<PermissionItem, 'key'>, id: string) => { if (!found.has(id)) found.set(id, { key: id, ...item }) }
  const notes: string[] = []

  const ms = sub.manuscripts[0]
  if (ms) {
    try {
      for (const { text, style } of await manuscriptParagraphs(ms)) {
        const m = text.match(CAPTION)
        if (!m && !/caption/i.test(style)) continue
        const p = captionPermission(text)
        if (p) add({ label: m ? `${m[1]} ${m[2]}` : 'A caption', text: text.slice(0, 400), ...p }, key(text))
      }
    } catch (err) {
      if (!(err instanceof UnreadableManuscript)) throw err
      notes.push(`The captions were not checked: ${err.message}`)
    }
  }

  for (const a of sub.assets) {
    const p = a.caption ? captionPermission(a.caption) : null
    if (p) { add({ label: a.figureLabel ?? a.filename, text: a.caption!.slice(0, 400), ...p }, key(a.caption!)); continue }
    if (!RASTER_MIME_TYPES.includes(a.mimeType) || a.fileSizeBytes > 40 * 1024 * 1024) continue
    try {
      const res = await fetch(`${process.env.IMAGE_SERVICE_URL ?? 'http://localhost:5002'}/inspect`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ image: (await downloadFromMinio(a.minioKey)).toString('base64'), only: 'copyright' }),
        signal: AbortSignal.timeout(60_000),
      })
      if (res.status === 400) continue
      if (!res.ok) throw new Error(`The image service answered ${res.status}`)
      const { copyright } = await res.json() as { copyright?: string | null }
      if (copyright) add({
        label: a.figureLabel ?? a.filename, text: copyright.slice(0, 300), state: 'needed',
        reason: 'The picture file names a copyright owner. Check that it is one of the authors.',
      }, key(`${a.filename}|${copyright}`))
    } catch (err) {
      if (!notes.includes('Some picture files could not be checked')) notes.push('Some picture files could not be checked')
      console.error('[permissions] picture check failed:', err)
    }
  }

  const before = new Map(((sub.permissionsReport as { items?: PermissionItem[] } | null)?.items ?? []).map(i => [i.key, i.cleared]))
  const items = [...found.values()].map(i => ({ ...i, ...(before.get(i.key) ? { cleared: before.get(i.key) } : {}) }))
  if (!items.length && notes.length) return { status: 'skipped', reason: notes.join('. '), items }
  return {
    status: permissionStatus(items), items,
    ...(notes.length ? { notes } : {}),
  }
}

export const permissionStatus = (items: PermissionItem[]) => items.some(i => !i.cleared) ? 'warn' : 'pass'
