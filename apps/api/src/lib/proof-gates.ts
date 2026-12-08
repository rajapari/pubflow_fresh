import { TRPCError } from '@trpc/server'
import type { PrismaClient, Prisma } from '@pubflow/db'

type Db = PrismaClient | Prisma.TransactionClient

// A proof review's own status records the reviewer's decision. (It used to
// be overwritten with SUBMITTED, which lost the decision — see
// proofReview.submit.) SUBMITTED only survives on rows from before that fix
// whose decision couldn't be recovered; they count as decided, not approved.
export const PROOF_DECIDED_STATUSES = ['APPROVED', 'REJECTED', 'NEEDS_REVISION', 'SUBMITTED'] as const

export const PDF_OUTPUT_FORMATS = ['PDF_PRINT', 'PDF_WEB'] as const

/** True when the latest proof round has reviewers and every one approved. */
export async function isProofApproved(db: Db, submissionId: string): Promise<boolean> {
  const latest = await db.proofReview.findFirst({
    where: { submissionId }, orderBy: { round: 'desc' }, select: { round: true },
  })
  if (!latest) return false
  const round = await db.proofReview.findMany({
    where: { submissionId, round: latest.round }, select: { status: true },
  })
  return round.length > 0 && round.every(r => r.status === 'APPROVED')
}

/** A produced print PDF must have passed (or only warned on) preflight
 *  before the paper enters proof review. No print PDF at all isn't a block
 *  (some publications only produce PDF_WEB/EPUB). */
export async function assertPrintPreflightPassed(db: Db, submissionId: string): Promise<void> {
  const printOutput = await db.output.findFirst({
    where: { submissionId, format: 'PDF_PRINT', status: 'COMPLETED' },
    orderBy: { createdAt: 'desc' },
  })
  if (!printOutput) return
  const report = printOutput.preflightReport as { status?: string } | null
  if (!report || report.status === 'pending')
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'Preflight check has not completed yet for the print PDF — try again shortly.' })
  if (report.status === 'fail' || report.status === 'error')
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'Preflight check failed for the print PDF — fix the reported issues and re-run typesetting before moving to proof review.' })
}

const VALIDATED_FORMATS = ['JATS_XML', 'EPUB'] as const
const FORMAT_NAME: Record<string, string> = { JATS_XML: 'JATS XML', EPUB: 'EPUB' }

/** The XML/EPUB counterpart of the print preflight gate. For each article,
 *  the newest completed JATS XML and EPUB output must have passed (or only
 *  warned on) validation before publishing — these are the files deposited
 *  to PubMed Central and served to readers. An article with neither format
 *  isn't blocked. Returns one readable line per problem. */
export async function publishValidationProblems(
  db: Db, submissions: Array<{ id: string; title: string }>,
): Promise<string[]> {
  if (!submissions.length) return []
  const outputs = await db.output.findMany({
    where: {
      submissionId: { in: submissions.map(s => s.id) },
      format: { in: [...VALIDATED_FORMATS] },
      status: 'COMPLETED',
    },
    orderBy: { createdAt: 'desc' },
    select: { submissionId: true, format: true, validationReport: true },
  })
  const title = new Map(submissions.map(s => [s.id, s.title]))
  const seen = new Set<string>()
  const problems: string[] = []
  for (const o of outputs) {
    const key = `${o.submissionId}:${o.format}`
    if (seen.has(key)) continue // only the newest output of each format counts
    seen.add(key)
    const status = (o.validationReport as { status?: string } | null)?.status
    if (status === 'pass' || status === 'warn') continue
    const what = FORMAT_NAME[o.format] ?? o.format
    problems.push(!status || status === 'pending'
      ? `"${title.get(o.submissionId)}": ${what} hasn't finished validation yet`
      : `"${title.get(o.submissionId)}": ${what} failed validation — fix it and regenerate`)
  }
  return problems
}
