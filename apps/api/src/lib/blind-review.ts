// Double-blind peer review: what a reviewer may see, and the anonymized
// manuscript copy they get instead of the original.
//
// The rule everywhere: a PEER_REVIEWER on a publication with
// doubleBlindReview on never receives the author's identity — not in API
// data (author, co-authors, statements, history) and not in the file itself
// (they get Manuscript.anonymizedKey, made by the Anonymizer bot or
// uploaded by an editor). If no blind copy exists they get an error, never
// the original as a fallback.
import { TRPCError } from '@trpc/server'
import type { PrismaClient, Prisma } from '@pubflow/db'
import { QUEUES } from '@pubflow/types'
import type { AuthUser } from '@pubflow/types'
import type { Context } from '../trpc/context.js'

type Queues = Context['queues']

export type Anonymization = {
  status?: 'pending' | 'done' | 'unsupported' | 'error'
  source?: 'bot' | 'editor'
  retryable?: boolean
  ranAt?: string
  requestedAt?: string
  reason?: string
} | null

export async function isBlindReviewer(
  prisma: PrismaClient, user: Pick<AuthUser, 'role'>, sub: { publicationId: string },
): Promise<boolean> {
  if (user.role !== 'PEER_REVIEWER') return false
  const pub = await prisma.publication.findUnique({
    where: { id: sub.publicationId }, select: { doubleBlindReview: true },
  })
  return Boolean(pub?.doubleBlindReview)
}

const STUCK_PENDING_MS = 15 * 60_000
const RETRY_ERROR_MS = 2 * 60_000

/** Should the bot (re)make this version's blind copy? */
export function needsBlindCopy(a: Anonymization, now = Date.now()): boolean {
  if (!a) return true
  if (a.status === 'pending') return now - Date.parse(a.requestedAt ?? '') > STUCK_PENDING_MS
  if (a.status === 'error' && a.retryable) return now - Date.parse(a.ranAt ?? '') > RETRY_ERROR_MS
  return false
}

export async function requestBlindCopy(
  prisma: PrismaClient, queues: Queues,
  ms: { id: string; submissionId: string }, opts: { force?: boolean } = {},
): Promise<void> {
  await prisma.manuscript.update({
    where: { id: ms.id },
    data: { anonymization: { status: 'pending', source: 'bot', requestedAt: new Date().toISOString() } as Prisma.InputJsonValue },
  })
  await queues[QUEUES.EDITORIAL].add('anonymize', {
    type: 'ANONYMIZE', submissionId: ms.submissionId, manuscriptId: ms.id, ...(opts.force ? { force: true } : {}),
  })
}

/** Queue the latest version's blind copy if the publication is double-blind
 *  and it doesn't have one yet. Called as a submission enters review. */
export async function prepareBlindCopyForLatest(
  prisma: PrismaClient, queues: Queues, submissionId: string,
): Promise<void> {
  const ms = await prisma.manuscript.findFirst({
    where: { submissionId, isLatest: true, submission: { publication: { doubleBlindReview: true } } },
    select: { id: true, submissionId: true, anonymization: true },
  })
  if (ms && needsBlindCopy(ms.anonymization as Anonymization)) await requestBlindCopy(prisma, queues, ms)
}

/** The storage key a blind reviewer may download for this version — or a
 *  clear error (queueing the bot first if nothing is under way). */
export async function blindCopyKeyOrThrow(
  prisma: PrismaClient, queues: Queues,
  ms: { id: string; submissionId: string; anonymizedKey: string | null; anonymization: unknown },
): Promise<string> {
  if (ms.anonymizedKey) return ms.anonymizedKey
  const a = ms.anonymization as Anonymization
  if (needsBlindCopy(a)) {
    await requestBlindCopy(prisma, queues, ms)
    throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'The anonymized copy for blind review is being prepared. Try again in a minute.' })
  }
  throw new TRPCError({
    code: 'PRECONDITION_FAILED',
    message: a?.status === 'pending'
      ? 'The anonymized copy for blind review is being prepared. Try again in a minute.'
      : "The anonymized copy for blind review isn't ready yet — the editorial office needs to prepare it.",
  })
}

/** Submission data as a blind reviewer may see it. */
export function redactForBlindReviewer<T extends Record<string, unknown>>(sub: T, reviewerId: string): T {
  const reviews = Array.isArray(sub['reviews'])
    ? (sub['reviews'] as Array<{ reviewerId?: string }>).filter(r => r.reviewerId === reviewerId)
    : sub['reviews']
  const manuscripts = Array.isArray(sub['manuscripts'])
    ? (sub['manuscripts'] as Array<Record<string, unknown>>).map(safeManuscript)
    : sub['manuscripts']
  return {
    ...sub,
    author: null, authorId: null, coAuthors: [],
    // Free-text statements routinely name the authors, their institution,
    // grant holders or their own data repositories.
    ethicsStatement: null, fundingStatement: null, coiStatement: null,
    dataAvailabilityStatement: null, trialRegistrationNumber: null,
    complianceReport: null, dataAvailabilityReport: null, licenseReport: null, permissionsReport: null,
    // Read from the manuscript's title page, so it names the authors.
    extractedMetadata: null,
    similarityReport: null, referenceReport: null, integrityReport: null, screeningReport: null, rebuttalReport: null, apcReport: null,
    reviews, manuscripts,
    assets: [], outputs: [], workflowLogs: [], decisions: [],
  }
}

/** Version info only — no storage paths, no anonymizer report. */
export function safeManuscript(m: Record<string, unknown>) {
  return {
    id: m['id'], submissionId: m['submissionId'], format: m['format'], version: m['version'],
    isLatest: m['isLatest'], uploadedAt: m['uploadedAt'], fileSizeBytes: m['fileSizeBytes'],
    blindCopyReady: Boolean(m['anonymizedKey']),
  }
}
