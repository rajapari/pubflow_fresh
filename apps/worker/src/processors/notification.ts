import type { Job } from 'bullmq'
import nodemailer from 'nodemailer'
import { NotificationJobSchema, adapterMode, emailMock, EMAIL_TEMPLATES, emailTemplateFor, emailValues, renderEmailTemplate, type EmailTemplateKey } from '@pubflow/types'
import { prisma } from '../lib/prisma.js'

// SMTP_USER/SMTP_PASSWORD are optional — Mailpit (local dev/CI) takes none.
// Every real-world relay (SES, Postmark, SendGrid, etc.) requires both; this
// previously had no `auth` field at all, so production email silently never
// worked. SMTP_SECURE matches the usual port convention (587 = STARTTLS,
// upgraded automatically; 465 = implicit TLS) but is still explicit rather
// than inferred from the port, since relays vary.
const smtpUser = process.env.SMTP_USER
const smtpPass = process.env.SMTP_PASSWORD
const transport = nodemailer.createTransport({
  host: process.env.SMTP_HOST ?? 'mailpit',
  port: Number(process.env.SMTP_PORT ?? 1025),
  secure: process.env.SMTP_SECURE === 'true',
  ...(smtpUser && smtpPass ? { auth: { user: smtpUser, pass: smtpPass } } : {}),
})

const APP = process.env.APP_URL ?? 'http://localhost:3000'

type Scope = { tenantId: string | null; publicationId: string | null; publisherId: string | null; journal: string | null; title: string | null }

// Where an email belongs (organisation, publisher, journal), so the tenant's
// own wording for that journal is used. Looked up from what the job carries.
async function emailScope(data: Record<string, unknown>): Promise<Scope> {
  const none: Scope = { tenantId: null, publicationId: null, publisherId: null, journal: null, title: null }
  const str = (k: string) => (typeof data[k] === 'string' && data[k] ? data[k] as string : null)
  try {
    const publicationId = str('publicationId')
    if (publicationId) {
      const p = await prisma.publication.findUnique({ where: { id: publicationId }, select: { tenantId: true, publisherId: true, title: true } })
      if (p) return { tenantId: p.tenantId, publicationId, publisherId: p.publisherId, journal: p.title, title: null }
    }
    const submissionId = str('submissionId')
    if (submissionId) {
      const s = await prisma.submission.findUnique({
        where: { id: submissionId },
        select: { tenantId: true, title: true, publication: { select: { id: true, publisherId: true, title: true } } },
      })
      if (s) return { tenantId: s.tenantId, publicationId: s.publication.id, publisherId: s.publication.publisherId, journal: s.publication.title, title: s.title }
    }
    return { ...none, tenantId: str('tenantId') }
  } catch (err) {
    console.error('[Notification] could not look up where the email belongs:', err)
    return none
  }
}

/** The tenant's most specific wording for this email, if it has any. */
export async function customTemplate(scope: Scope, key: EmailTemplateKey) {
  if (!scope.tenantId) return null
  const rows = await prisma.emailTemplate.findMany({
    where: {
      tenantId: scope.tenantId, key,
      OR: [
        { publisherId: null, publicationId: null },
        ...(scope.publisherId ? [{ publisherId: scope.publisherId, publicationId: null }] : []),
        ...(scope.publicationId ? [{ publicationId: scope.publicationId }] : []),
      ],
    },
    select: { subject: true, body: true, publisherId: true, publicationId: true },
  })
  const rank = (r: { publisherId: string | null; publicationId: string | null }) => (r.publicationId ? 0 : r.publisherId ? 1 : 2)
  return rows.sort((a, b) => rank(a) - rank(b))[0] ?? null
}

/** Subject and HTML for one job: the tenant's wording, else the built-in one. */
export async function composeEmail(template: string, data: Record<string, unknown>) {
  const key = emailTemplateFor(template, data)
  if (!key) return null
  const scope = await emailScope(data)
  const own = await customTemplate(scope, key).catch((err) => {
    console.error(`[Notification] ${key}: custom wording unavailable, using the default:`, err)
    return null
  })
  const def = EMAIL_TEMPLATES[key]
  const values = emailValues(key, data, { appUrl: APP, journal: scope.journal, title: scope.title })
  const { subject, html } = renderEmailTemplate(own?.subject ?? def.subject, own?.body ?? def.body, values)
  const headers = key === 'ARTICLE_ALERT' && values.vars['unsubscribeUrl']
    ? { 'List-Unsubscribe': `<${values.vars['unsubscribeUrl']}>` }
    : undefined
  return { subject, html, headers }
}

// The editorial office for a submission: chief, section and managing
// editors, plus the guest editors of the special issue it was sent to
// (never one who is also its author).
async function editorialRecipients(submissionId: string): Promise<string[]> {
  const submission = await prisma.submission.findUnique({
    where: { id: submissionId },
    select: {
      tenantId: true, authorId: true,
      targetIssue: { select: { guestEditors: { select: { user: { select: { id: true, email: true, status: true } } } } } },
    },
  })
  if (!submission) return []
  const editors = await prisma.user.findMany({
    where: {
      tenantId: submission.tenantId,
      role: { in: ['EDITOR_IN_CHIEF', 'SECTION_EDITOR', 'MANAGING_EDITOR'] },
      status: 'ACTIVE',
    },
    select: { email: true },
  })
  const guests = (submission.targetIssue?.guestEditors ?? [])
    .map(g => g.user)
    .filter(u => u.status === 'ACTIVE' && u.id !== submission.authorId)
  return [...new Set([...editors, ...guests].map(e => e.email))]
}

async function resolveRecipients(template: string, data: Record<string, unknown>): Promise<string[]> {
  const submissionId = data['submissionId'] as string | undefined
  const reviewId = data['reviewId'] as string | undefined

  switch (template) {
    case 'SUBMISSION_RECEIVED':
    case 'REVISION_RECEIVED': {
      if (!submissionId) return []
      // Send to all EDITOR_IN_CHIEF and SECTION_EDITOR in the tenant
      return editorialRecipients(submissionId)
    }

    case 'REVIEW_INVITED': {
      if (!reviewId) return []
      const review = await prisma.review.findUnique({
        where: { id: reviewId },
        include: { reviewer: true },
      })
      return review ? [review.reviewer.email] : []
    }

    case 'REVIEW_DECLINED':
    case 'REVIEW_SUBMITTED': {
      // Notify all editors in the tenant that a review is ready
      if (!submissionId) return []
      return editorialRecipients(submissionId)
    }

    case 'DECISION_MADE': {
      if (!submissionId) return []
      // Send to the submission author
      const submission = await prisma.submission.findUnique({
        where: { id: submissionId },
        include: { author: true },
      })
      return submission ? [submission.author.email] : []
    }

    case 'ARTWORK_REPLACEMENT_REQUESTED':
    case 'SUBMISSION_ACKNOWLEDGED':
    case 'RETURNED_TO_AUTHOR':
    case 'REVISION_ACKNOWLEDGED':
    case 'REVISION_REQUESTED':
    case 'PROOF_READY':
    case 'PROOF_CHANGES_REQUESTED':
    case 'PUBLISHED': {
      if (!submissionId) return []
      // Send to the submission author
      const submission = await prisma.submission.findUnique({
        where: { id: submissionId },
        include: { author: true },
      })
      return submission ? [submission.author.email] : []
    }

    case 'COPY_EDIT_ASSIGNED':
    case 'ARTWORK_READY':
    case 'SUBMISSION_WITHDRAWN':
      // Caller always passes to:[email] explicitly
      return []

    default:
      return []
  }
}

export async function notificationProcessor(job: Job) {
  const d = NotificationJobSchema.parse(job.data)
  
  // Resolve recipients if not provided
  let recipients = d.to.length > 0 ? d.to : await resolveRecipients(d.template, d.data as Record<string, unknown>)
  
  if (!recipients.length) {
    console.warn(`[Notification] ${d.template}: No recipients found`)
    return
  }

  const email = await composeEmail(d.template, d.data as Record<string, unknown>)
  if (!email) { console.warn(`Unknown template: ${d.template}`); return }
  const { subject, html, headers } = email

  // allSettled, not all: one bad recipient must not blow up the whole batch.
  // On partial failure we narrow the job's own `to` list to just the
  // failures before throwing, so BullMQ's retry re-sends only to those
  // recipients instead of duplicating mail to everyone who already got it.
  // Adapter layer (X3): SMTP_HOST is the mail catcher in development
  // (sandbox) or the real relay (live); mock and off send nothing. Each
  // email job is already in the audit trail, so it isn't recorded twice.
  const mode = adapterMode('email', { configured: true })
  if (mode === 'off') return { sent: 0, skipped: 'email is off' }
  const send = (to: string) => mode === 'mock'
    ? emailMock.send({ to, subject, html })
    : transport.sendMail({ from: process.env.SMTP_FROM ?? 'noreply@pubflow.local', to, subject, html, ...(headers ? { headers } : {}) })
  const results = await Promise.allSettled(recipients.map(send))
  const failed = recipients.filter((_, i) => results[i]?.status === 'rejected')

  if (failed.length) {
    console.error(`[Notification] ${d.template}: failed for ${failed.length}/${recipients.length} recipient(s)`)
    await job.updateData({ ...d, to: failed })
    throw new Error(`Failed to send ${d.template} to: ${failed.join(', ')}`)
  }

  console.info(`✅ [Notification] ${d.template} sent to ${recipients.length} recipient(s)`)
}
