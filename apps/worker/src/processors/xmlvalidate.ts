// ── XML/EPUB Validator Bot (Stage 11) ────────────────────
// Publication gate for generated JATS XML and EPUB outputs: JATS structural
// checks (front matter, identifiers, graphics hrefs) and epubcheck — see
// services/xmlvalidate/server.py. Writes Output.validationReport with the
// same shape as preflightReport; a 'fail' should block PUBLISHED the same
// way preflight blocks PROOF_REVIEW.
import { Queue, type Job } from 'bullmq'
import type { Prisma } from '@pubflow/db'
import { XmlValidateJobSchema, QUEUES } from '@pubflow/types'
import { prisma } from '../lib/prisma.js'
import { getConnection } from '../lib/redis-connection.js'
import { downloadFromMinio } from '../lib/storage.js'
import { settingsForSubmission } from '../lib/production-settings.js'

const notificationQueue = new Queue(QUEUES.NOTIFICATION, { connection: getConnection() })

type Check = { level?: string; code?: string; message?: string }

/** Who hears about a file's warnings/errors: the person who generated it;
 *  for a system-started job, the journal's production staff (its vendor's
 *  project managers when production is outsourced, otherwise the production
 *  editors, otherwise the editor-in-chief). */
export async function validationRecipients(outputId: string): Promise<string[]> {
  const out = await prisma.output.findUnique({
    where: { id: outputId },
    select: {
      requestedBy: { select: { email: true, status: true } },
      submission: { select: { tenantId: true, publication: { select: { vendorId: true } } } },
    },
  })
  if (!out) return []
  if (out.requestedBy && out.requestedBy.status === 'ACTIVE') return [out.requestedBy.email]
  const tenantId = out.submission.tenantId
  const vendorId = out.submission.publication.vendorId
  const tiers: Prisma.UserWhereInput[] = [
    ...(vendorId ? [{ role: 'VENDOR_MANAGER' as const, vendorId }] : []),
    { role: 'PRODUCTION_EDITOR', vendorId: null },
    { role: 'EDITOR_IN_CHIEF' },
  ]
  for (const where of tiers) {
    const users = await prisma.user.findMany({ where: { ...where, tenantId, status: 'ACTIVE' }, select: { email: true } })
    if (users.length) return users.map(u => u.email)
  }
  return []
}

async function notifyIssues(d: { submissionId: string; outputId: string; kind: string }, report: { status: string; checks: unknown[]; rules: { warningsBlock?: boolean } }) {
  const issues = (report.checks as Check[])
    .filter(c => c.level === 'warning' || c.level === 'error')
    .map(c => ({ level: c.level!, message: c.message ?? c.code ?? 'Unspecified problem' }))
  if (report.status === 'pass' || !issues.length) return
  const to = await validationRecipients(d.outputId)
  if (!to.length) return
  const sub = await prisma.submission.findUniqueOrThrow({
    where: { id: d.submissionId }, select: { title: true, publication: { select: { title: true } } },
  })
  await notificationQueue.add('output-validation-issues', {
    type: 'NOTIFICATION', to, template: 'OUTPUT_VALIDATION_ISSUES',
    data: {
      submissionId: d.submissionId, outputId: d.outputId, title: sub.title, journal: sub.publication.title,
      format: d.kind === 'jats' ? 'JATS XML' : 'EPUB', status: report.status, issues,
      warningsBlock: !!report.rules.warningsBlock,
    },
  })
}

export async function xmlvalidateProcessor(job: Job) {
  const d = XmlValidateJobSchema.parse(job.data)
  try {
    const file = await downloadFromMinio(d.inputMinioKey)

    // The journal's rules (Publisher Setup › XML & EPUB validation).
    const { settings } = await settingsForSubmission(d.submissionId)
    const rules = {
      jatsFlavour:          settings.validation.jatsFlavour,
      requireLicense:       settings.validation.requireLicenseInXml,
      requireAccessibility: settings.validation.requireEpubAccessibility,
      warningsBlock:        settings.validation.warningsBlockPublishing,
    }

    const res = await fetch(`${process.env.XMLVALIDATE_SERVICE_URL ?? 'http://localhost:4300'}/validate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: d.kind, content: file.toString('base64'), rules }),
    })
    if (!res.ok) throw new Error(await res.text())

    const body = await res.json() as { status: 'pass' | 'warn' | 'fail'; checks: unknown[] }
    const validationReport = { ...body, rules, ranAt: new Date().toISOString() }

    await prisma.output.update({
      where: { id: d.outputId },
      data: { validationReport: validationReport as unknown as Prisma.InputJsonValue },
    })

    await prisma.workflowLog.create({
      data: {
        submissionId: d.submissionId,
        toStatus: 'APPROVED',
        performedBy: 'SYSTEM',
        note: `${d.kind.toUpperCase()} validation: ${body.status}`,
        metadata: validationReport as unknown as Prisma.InputJsonValue,
      },
    })

    // Warnings and errors go to whoever is responsible for the file. Best
    // effort: a mail hiccup must not turn a finished validation into an error.
    try {
      await notifyIssues(d, validationReport)
    } catch (err) {
      console.error('[xmlvalidate] could not queue the validation notice:', err)
    }

    return validationReport
  } catch (err) {
    const validationReport = {
      status: 'error' as const, checks: [], error: String(err), ranAt: new Date().toISOString(),
    }
    await prisma.output.update({
      where: { id: d.outputId },
      data: { validationReport: validationReport as unknown as Prisma.InputJsonValue },
    })
    throw err
  }
}
