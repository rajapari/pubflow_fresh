// Audit trail (X7): helpers shared by the API (every mutation a person
// makes) and the worker (every job a tool runs), so both record the same
// shape and tie events to the same article.

/** Ids worth recording from a request or a job: top-level `id`, `…Id` and
 *  `…Ids` fields holding ids. Never the rest of the input (it can hold
 *  manuscript text, review comments or passwords). */
export function auditIds(input: unknown): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {}
  if (!input || typeof input !== 'object' || Array.isArray(input)) return out
  const isId = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 64 && /^[A-Za-z0-9_-]+$/.test(v)
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    if (k === 'id' || /Id$/.test(k)) { if (isId(v)) out[k] = v }
    else if (/Ids$/.test(k) && Array.isArray(v)) {
      const ids = v.filter(isId).slice(0, 50)
      if (ids.length) out[k] = ids
    }
  }
  return out
}

// Short, non-sensitive choices that explain an action ("decision: ACCEPT").
const DETAIL_KEYS = [
  'status', 'toStatus', 'decision', 'recommendation', 'role', 'format', 'engine', 'kind',
  'level', 'key', 'action', 'type', 'frequency', 'round', 'version', 'assetType',
]

/** The short choices made in a request (enum-like values only). */
export function auditDetails(input: unknown): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {}
  if (!input || typeof input !== 'object' || Array.isArray(input)) return out
  for (const k of DETAIL_KEYS) {
    const v = (input as Record<string, unknown>)[k]
    if (typeof v === 'number' || typeof v === 'boolean') out[k] = v
    else if (typeof v === 'string' && v.length <= 64) out[k] = v
  }
  return out
}

// Minimal view of the Prisma client used to place an event (kept
// structural so this package needn't depend on the generated client).
type Finder = { findUnique: (args: any) => Promise<any> }
export type AuditDb = {
  submission: Finder; publication: Finder; issue: Finder; output: Finder; asset: Finder
  manuscript: Finder; copyEdit: Finder; review: Finder; proofReview: Finder; user: Finder
}

/** Which tenant and article an event belongs to, from the ids it carries.
 *  `path` is the API procedure (e.g. "submission.withdraw"), whose plain
 *  `id` then names that kind of record. */
export async function auditScope(
  db: AuditDb, ids: Record<string, string | string[]>, path = '',
): Promise<{ tenantId: string | null; submissionId: string | null }> {
  const one = (k: string) => (typeof ids[k] === 'string' ? ids[k] as string : null)
  const area = path.split('.')[0] ?? ''
  const bySubmission = async (id: string | null) => {
    if (!id) return null
    const s = await db.submission.findUnique({ where: { id }, select: { id: true, tenantId: true } })
    return s ? { tenantId: s.tenantId as string, submissionId: s.id as string } : null
  }
  const via = async (model: keyof AuditDb, id: string | null) => {
    if (!id) return null
    const row = await db[model].findUnique({ where: { id }, select: { submissionId: true } })
    return bySubmission(row?.submissionId ?? null)
  }
  try {
    const found =
      (await bySubmission(one('submissionId') ?? (area === 'submission' ? one('id') : null)))
      ?? (await via('output', one('outputId') ?? (area === 'typesetting' ? one('id') : null)))
      ?? (await via('copyEdit', one('copyEditId') ?? (area === 'copyEdit' ? one('id') : null)))
      ?? (await via('review', one('reviewId') ?? (area === 'review' ? one('id') : null)))
      ?? (await via('proofReview', one('proofReviewId') ?? (area === 'proofReview' ? one('id') : null)))
      ?? (await via('asset', one('assetId') ?? (area === 'asset' ? one('id') : null)))
      ?? (await via('manuscript', one('manuscriptId')))
    if (found) return found
    const pubId = one('publicationId')
    if (pubId) {
      const p = await db.publication.findUnique({ where: { id: pubId }, select: { tenantId: true } })
      if (p) return { tenantId: p.tenantId, submissionId: null }
    }
    const issueId = one('issueId') ?? (area === 'issue' ? one('id') : null)
    if (issueId) {
      const i = await db.issue.findUnique({ where: { id: issueId }, select: { publication: { select: { tenantId: true } } } })
      if (i) return { tenantId: i.publication.tenantId, submissionId: null }
    }
  } catch {
    // An event that can't be placed is still recorded (without an article).
  }
  return { tenantId: null, submissionId: null }
}
