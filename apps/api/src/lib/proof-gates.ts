import { TRPCError } from '@trpc/server'
import type { PrismaClient, Prisma } from '@pubflow/db'
import { prisma as raw } from './prisma.js'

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

/** Corrections production accepted but no new version carries yet. */
export function unappliedCorrections(db: Db, submissionId: string): Promise<number> {
  return db.proofCorrection.count({ where: { submissionId, status: 'ACCEPTED' } })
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

/** Before a paper goes (back) to proof review (DEF-14, DEF-21): there is a
 *  typeset PDF, it was made after the manuscript last changed, no accepted
 *  correction is still waiting to be applied, and the print PDF passed
 *  preflight. A paper used to go back to Proof Review with its corrections
 *  unapplied and the old PDF. */
export async function assertReadyForProof(db: Db, submissionId: string, outputId?: string): Promise<void> {
  const pending = await unappliedCorrections(db, submissionId)
  if (pending)
    throw new TRPCError({ code: 'BAD_REQUEST', message: `${pending} accepted correction${pending === 1 ? ' is' : 's are'} not applied yet. Apply them from the proof workbench (or reject them), then typeset again.` })
  // The PDF being proofed: the one chosen, else the newest.
  const pdf = await db.output.findFirst({
    where: { submissionId, status: 'COMPLETED', format: { in: [...PDF_OUTPUT_FORMATS] }, ...(outputId ? { id: outputId } : {}) },
    orderBy: [{ generatedAt: 'desc' }, { createdAt: 'desc' }],
    select: { generatedAt: true, createdAt: true, masterId: true },
  })
  if (!pdf)
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'There is no typeset PDF to proof yet. Typeset the paper first.' })
  const stale = await pdfOutdatedBy(db, submissionId, pdf.generatedAt ?? pdf.createdAt, pdf.masterId)
  if (stale)
    throw new TRPCError({ code: 'BAD_REQUEST', message: `${stale} after this PDF was made. Typeset it again before sending it to proof.` })
  await assertPrintPreflightPassed(db, submissionId)
}

/** What changed after a PDF of this date was made, as the start of a
 *  sentence ("The manuscript changed (version 6)"), or null. The typeset
 *  files take the title, abstract and keywords from the submission record,
 *  so a proof correction made there (proofReview.applyToRecord, OBS-38)
 *  outdates the PDF too. */
export async function pdfOutdatedBy(_db: Db, submissionId: string, made: Date, masterId?: string | null): Promise<string | null> {
  // Read in full, not through the caller's scoped client: a production
  // role's copy of the history has its metadata removed, which hid a title
  // change from this check (found with DEF-23). The caller's access to the
  // paper is checked before this runs.
  const manuscript = await raw.manuscript.findFirst({
    // (`not` alone would also skip rows with no source recorded.)
    where: { submissionId, isLatest: true, OR: [{ source: null }, { source: { not: 'snapshot' } }] },
    orderBy: { uploadedAt: 'desc' },
    select: { version: true, uploadedAt: true },
  })
  if (manuscript && manuscript.uploadedAt > made) return `The manuscript changed (version ${manuscript.version})`
  // F0: a newer content master than the one the PDF was made from (the
  // artwork put in, corrections applied, the record's text changed).
  const master = await raw.contentMaster.findFirst({
    where: { submissionId, isLatest: true, status: 'COMPLETED' }, select: { id: true, version: true, completedAt: true },
  })
  if (master && master.id !== masterId && master.completedAt && master.completedAt > made)
    return `The content master changed (version ${master.version})`
  const since = await raw.workflowLog.findMany({
    where: { submissionId, createdAt: { gt: made } },
    orderBy: { createdAt: 'desc' },
    select: { metadata: true },
  })
  const field = since.map(l => (l.metadata as { recordChange?: string } | null)?.recordChange).find(Boolean)
  return field ? `The ${field} in the submission record changed` : null
}

/** DEF-21: an open proof round follows the newest PDF of its kind. A round
 *  used to stay on the PDF it was opened with, so a proofreader approved a
 *  PDF made before the corrections. */
export async function moveOpenRoundsToNewestPdf(db: Db, submissionId: string): Promise<void> {
  const open = await db.proofReview.findMany({
    where: { submissionId, status: { notIn: [...PROOF_DECIDED_STATUSES] }, outputId: { not: null } },
    select: { id: true, output: { select: { id: true, format: true } } },
  })
  for (const r of open) {
    if (!r.output) continue
    const newest = await db.output.findFirst({
      where: { submissionId, status: 'COMPLETED', format: r.output.format },
      orderBy: [{ generatedAt: 'desc' }, { createdAt: 'desc' }], select: { id: true },
    })
    if (newest && newest.id !== r.output.id) await db.proofReview.update({ where: { id: r.id }, data: { outputId: newest.id } })
  }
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

/** The round a new proof reviewer joins: the current round while anyone in
 *  it is still working, the next one once all of it is decided (a decided
 *  round has already sent the paper on, or back to typesetting). */
export async function proofRounds(
  db: { proofReview: { findMany(args: { where: { submissionId: string }; select: { round: true; status: true } }): Promise<Array<{ round: number; status: string }>> } },
  submissionId: string,
): Promise<{ open: number | null; next: number }> {
  const rows = await db.proofReview.findMany({ where: { submissionId }, select: { round: true, status: true } })
  const latest = rows.reduce((m, r) => Math.max(m, r.round), 0)
  if (!latest) return { open: null, next: 1 }
  const decided = rows.filter(r => r.round === latest).every(r => (PROOF_DECIDED_STATUSES as readonly string[]).includes(r.status))
  return decided ? { open: null, next: latest + 1 } : { open: latest, next: latest }
}

/** Two corrections that change overlapping words in different ways
 *  (OBS-36: the author and the proofreader both rewrote the same heading).
 *  The same change marked twice is a duplicate, not a conflict. */
export function correctionsConflict(
  a: { kind: string; targetText: string | null; newText: string | null },
  b: { kind: string; targetText: string | null; newText: string | null },
): boolean {
  const x = a.targetText?.trim(), y = b.targetText?.trim()
  if (!x || !y) return false
  if (!(x.includes(y) || y.includes(x))) return false
  return !(a.kind === b.kind && x === y && (a.newText ?? '') === (b.newText ?? ''))
}
