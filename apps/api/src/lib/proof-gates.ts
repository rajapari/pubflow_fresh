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
