// Bot reports (screening triage, similarity, rebuttal analysis, compliance,
// style checks…) are advice to the editorial office. Authors and reviewers
// never get them, and neither does a staff member looking at their own paper.
//
// Applied to every signed-in procedure's result (trpc/procedures.ts) rather
// than query by query, so no route that returns a whole submission can leak
// them. The APC report stays: it is the author's own invoice.
import type { AuthUser } from '@pubflow/types'

const REPORT_FIELDS = new Set([
  'screeningReport', 'similarityReport', 'referenceReport', 'integrityReport', 'qualityReport', 'rebuttalReport', 'complianceReport', 'dataAvailabilityReport',
  'licenseReport', 'permissionsReport', 'promoKit', 'archivalReport', 'anonymization', 'botReport', 'referenceStyle', 'layoutReport', 'accessibilityReport',
])
// A chapter author is an author; a series editor reads, as a reader (X5).
const NO_REPORT_ROLES = new Set(['AUTHOR', 'CO_AUTHOR', 'PEER_REVIEWER', 'READER', 'CHAPTER_AUTHOR', 'SERIES_EDITOR'])

interface LogRow { fromStatus?: string | null; toStatus?: string; performedBy?: string | null; note?: string | null }

/** Paper history as its author may see it: status changes, what people did
 *  and the invoice, but no bot findings. */
export function authorLogs<T extends LogRow>(rows: T[]): T[] {
  return rows
    .filter(l => l.performedBy !== 'SYSTEM'
      || (!!l.fromStatus && l.fromStatus !== l.toStatus)
      || /^APC\b/.test(l.note ?? ''))
    .map(l => ({ ...l, metadata: null }))
}

export const seesNoReports = (user: AuthUser, authorId?: string | null): boolean =>
  NO_REPORT_ROLES.has(user.role) || (!!authorId && authorId === user.id)

/** `value` without the bot reports this user may not see. */
export function hideBotReports(value: unknown, user: AuthUser, ownPaper = false): unknown {
  if (Array.isArray(value)) return value.map(v => hideBotReports(v, user, ownPaper))
  // Only plain objects: Dates, Decimals and Buffers pass through untouched.
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) return value
  // Once inside someone's own paper, everything under it is theirs too.
  const hide = ownPaper || seesNoReports(user, (value as { authorId?: string | null }).authorId)
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value)) {
    if (hide && REPORT_FIELDS.has(k)) out[k] = null
    else if (hide && k === 'workflowLogs' && Array.isArray(v)) out[k] = authorLogs(v as LogRow[])
    else out[k] = hideBotReports(v, user, hide)
  }
  return out
}
