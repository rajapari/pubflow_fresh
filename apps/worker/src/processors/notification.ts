import type { Job } from 'bullmq'
import nodemailer from 'nodemailer'
import { NotificationJobSchema } from '@pubflow/types'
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

// Values embedded below (submission titles, decision text, names, free-text
// completeness messages) come from user-controlled DB fields. Escape before
// interpolating into HTML so a title like `<img src=x onerror=...>` can't
// execute in an HTML-rendering mail client.
function escapeHtml(v: unknown): string {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

const alertLink = (token: unknown, action: 'confirm' | 'unsubscribe') =>
  `${APP}/alerts?action=${action}&token=${encodeURIComponent(String(token))}`

const NOTICE_NAME: Record<string, string> = {
  CORRECTION: 'Correction', EXPRESSION_OF_CONCERN: 'Expression of concern', RETRACTION: 'Retraction',
}

const TEMPLATES: Record<string, (d: Record<string,unknown>) => { subject: string; html: string; headers?: Record<string, string> }> = {
  SUBMISSION_RECEIVED: (d) => ({
    subject: `New Submission: ${d['title']}`,
    html: `<h2>New Submission Received</h2><p><strong>${escapeHtml(d['title'])}</strong></p><p><a href="${APP}/dashboard/submissions/${escapeHtml(d['submissionId'])}">View →</a></p>`,
  }),
  REVIEW_INVITED: (d) => ({
    subject: `Review Invitation: ${d['title']}`,
    html: `<h2>You have been invited to review a manuscript</h2><p><strong>${escapeHtml(d['title'])}</strong></p><p><a href="${APP}/dashboard/reviews">View invitation →</a></p>`,
  }),
  REVIEW_SUBMITTED: (d) => ({
    subject: `Review Completed: ${d['title']}`,
    html: `<h2>A peer review has been submitted</h2><p><strong>${escapeHtml(d['title'])}</strong> now has a new completed review.</p><p><a href="${APP}/dashboard/submissions/${escapeHtml(d['submissionId'])}">View submission →</a></p>`,
  }),
  DECISION_MADE: (d) => ({
    subject: `Editorial Decision: ${d['decision']}`,
    html: `<h2>Decision on your submission</h2><p><strong>Decision:</strong> ${escapeHtml(d['decision'])}</p><p><a href="${APP}/dashboard/submissions/${escapeHtml(d['submissionId'])}">View →</a></p>`,
  }),
  REVISION_REQUESTED: (d) => ({
    subject: 'Revision Requested',
    html: `<h2>Revision Requested</h2><p><a href="${APP}/dashboard/submissions/${escapeHtml(d['submissionId'])}">View Comments →</a></p>`,
  }),
  PROOF_READY: (d) => ({
    subject: 'Your proof is ready',
    html: `<h2>Proof Ready for Review</h2><p><a href="${APP}/dashboard/submissions/${escapeHtml(d['submissionId'])}">Review Proof →</a></p>`,
  }),
  PUBLISHED: (d) => ({
    subject: 'Your article has been published!',
    html: `<h2>Congratulations!</h2><p><strong>${escapeHtml(d['title'])}</strong> is now published.</p>`,
  }),
  REVIEW_REMINDER: (d) => {
    const overdue = d['isOverdue'] === true
    return {
      subject: overdue
        ? `OVERDUE: Review still pending — ${d['title']}`
        : `Reminder: Review due ${d['dueDate']} — ${d['title']}`,
      html: overdue
        ? `<h2>Review Overdue</h2><p>Your review for <strong>${escapeHtml(d['title'])}</strong> was due on <strong>${escapeHtml(d['dueDate'])}</strong> and is now overdue. Please submit as soon as possible.</p><p><a href="${APP}/dashboard/reviews">Submit your review →</a></p>`
        : `<h2>Review Due Soon</h2><p>A reminder that your review for <strong>${escapeHtml(d['title'])}</strong> is due on <strong>${escapeHtml(d['dueDate'])}</strong>.</p><p><a href="${APP}/dashboard/reviews">Submit your review →</a></p>`,
    }
  },
  COPY_EDIT_ASSIGNED: (d) => ({
    subject: `Copy Editing Assignment: ${d['title']}`,
    html: `<h2>You have been assigned to copy edit a manuscript</h2><p><strong>${escapeHtml(d['title'])}</strong></p><p><a href="${APP}/dashboard/copyediting">View assignment →</a></p>`,
  }),
  ARTWORK_READY: (d) => ({
    subject: `Artwork ready for review: ${d['title']}`,
    html: `<h2>A manuscript has entered artwork processing</h2><p><strong>${escapeHtml(d['title'])}</strong></p><p>Automatic image checks are running on its figures. Review the results and approve or flag each file.</p><p><a href="${APP}/dashboard/artwork">Open Artwork Review →</a></p>`,
  }),
  SUBMISSION_WITHDRAWN: (d) => ({
    subject: `Submission withdrawn: ${d['title']}`,
    html: `<h2>A submission has been withdrawn</h2><p><strong>${escapeHtml(d['title'])}</strong> was withdrawn${d['byAuthor'] === false ? ' by the editorial office' : ' by its author'}.</p>${d['reason'] ? `<p><strong>Reason:</strong> ${escapeHtml(d['reason'])}</p>` : ''}<p>Any outstanding review for it has been cancelled — no further action is needed.</p>`,
  }),
  COMPLETENESS_REPORT: (d) => {
    const fails = Array.isArray(d['fails']) ? d['fails'] as string[] : []
    const warns = Array.isArray(d['warns']) ? d['warns'] as string[] : []
    return {
      subject: `Action needed: your submission "${d['title']}" is incomplete`,
      html: `<h2>Your submission needs attention</h2>
<p>Our automated completeness check found problems with <strong>${escapeHtml(d['title'])}</strong> that will delay editorial review:</p>
<ul>${fails.map(f => `<li><strong>${escapeHtml(f)}</strong></li>`).join('')}</ul>
${warns.length ? `<p>Also worth reviewing:</p><ul>${warns.map(w => `<li>${escapeHtml(w)}</li>`).join('')}</ul>` : ''}
<p><a href="${APP}/dashboard/submissions/${escapeHtml(d['submissionId'])}">Fix your submission →</a></p>`,
    }
  },
  AUTHORSHIP_CONFIRMATION: (d) => ({
    subject: `Please confirm your authorship — ${d['title']}`,
    html: `<h2>Are you an author of this paper?</h2>
<p><strong>${escapeHtml(d['authorName'])}</strong> has submitted <strong>${escapeHtml(d['title'])}</strong> to <strong>${escapeHtml(d['journal'])}</strong> and listed you as a co-author.</p>
<p>Please sign in to confirm (or decline) your authorship:</p>
<p><a href="${APP}/dashboard/coauthor">${APP}/dashboard/coauthor</a></p>
<p>If you don't have an account yet, reply to the editorial office and they'll invite you with this email address.</p>`,
  }),
  COAUTHOR_ACCESS: (d) => ({
    subject: `You can now ${d['level'] === 'EDIT' ? 'edit' : 'view'} a paper — ${d['title']}`,
    html: `<h2>You have been given access to a paper</h2>
<p><strong>${escapeHtml(d['authorName'])}</strong> has given you ${d['level'] === 'EDIT' ? 'edit' : 'view'} access to <strong>${escapeHtml(d['title'])}</strong>, which lists you as a co-author.</p>
<p><a href="${APP}/dashboard/coauthor">Open your co-authored papers →</a></p>
<p>If you don't have an account yet, reply to the editorial office and they'll invite you with this email address.</p>`,
  }),
  OUTPUT_VALIDATION_ISSUES: (d) => {
    const issues = Array.isArray(d['issues']) ? d['issues'] as { level: string; message: string }[] : []
    const failed = d['status'] === 'fail'
    const errors = issues.filter(i => i.level === 'error')
    const warnings = issues.filter(i => i.level !== 'error')
    const list = (items: { message: string }[]) => `<ul>${items.map(i => `<li>${escapeHtml(i.message)}</li>`).join('')}</ul>`
    return {
      subject: `${failed ? 'Validation failed' : 'Validation warnings'}: ${d['format']} for "${d['title']}"`,
      html: `<h2>${failed ? 'The file failed validation' : 'The file passed with warnings'}</h2>
<p>The ${escapeHtml(d['format'])} generated for <strong>${escapeHtml(d['title'])}</strong> (${escapeHtml(d['journal'])}) was checked against the journal's XML &amp; EPUB rules.</p>
${errors.length ? `<p><strong>Errors</strong> (must be fixed before publishing):</p>${list(errors)}` : ''}
${warnings.length ? `<p><strong>Warnings</strong>${d['warningsBlock'] ? ' (this journal does not publish with warnings)' : ''}:</p>${list(warnings)}` : ''}
<p>Fix the source or the layout template and generate the file again.</p>
<p><a href="${APP}/dashboard/typesetting">Open Typesetting →</a></p>`,
    }
  },
  AUTHOR_QUERIES: (d) => {
    const n = Number(d['count']) || 1
    return {
      subject: `${d['reminder'] ? 'Reminder: ' : ''}${n === 1 ? 'a question' : `${n} questions`} about your article "${d['title']}"`,
      html: `<h2>The copy editor has ${n === 1 ? 'a question' : `${n} questions`} for you</h2>
<p>Your article <strong>${escapeHtml(d['title'])}</strong> is being copyedited, and it can't move on until ${n === 1 ? 'this is' : 'these are'} answered.</p>
<p><a href="${APP}/dashboard/submissions/${escapeHtml(d['submissionId'])}#queries">Answer now →</a></p>`,
    }
  },
  AUTHOR_QUERIES_ANSWERED: (d) => ({
    subject: `Author has answered: ${d['title']}`,
    html: `<h2>All your questions have been answered</h2><p><strong>${escapeHtml(d['title'])}</strong></p><p><a href="${APP}/dashboard/copyediting">Open copyediting →</a></p>`,
  }),
  NOTICE_PUBLISHED: (d) => {
    const kind = NOTICE_NAME[String(d['noticeType'])] ?? 'Notice'
    return {
      subject: `${kind}: ${d['articleTitle']}`,
      html: `<h2>${escapeHtml(kind)} published</h2>
<p>${escapeHtml(d['journal'])} has published this notice about <strong>${escapeHtml(d['articleTitle'])}</strong>:</p>
<blockquote><strong>${escapeHtml(d['title'])}</strong><br>${escapeHtml(d['body']).replace(/\r?\n/g, '<br>')}</blockquote>
${d['url'] ? `<p><a href="${escapeHtml(d['url'])}">View the article →</a></p>` : ''}`,
    }
  },
  ALERT_CONFIRM: (d) => ({
    subject: `Confirm: new articles from ${d['journal']}`,
    html: `<h2>Confirm your article alerts</h2>
<p>Someone asked for new articles from <strong>${escapeHtml(d['journal'])}</strong> to be sent to this address.</p>
<p><a href="${escapeHtml(alertLink(d['token'], 'confirm'))}">Yes, send them →</a></p>
<p>If it wasn't you, ignore this email and you won't hear from us again.</p>`,
  }),
  ARTICLE_ALERT: (d) => {
    const articles = (Array.isArray(d['articles']) ? d['articles'] : []) as { title: string; authors: string; url: string }[]
    const notices = (Array.isArray(d['notices']) ? d['notices'] : []) as { type: string; title: string; article: string; url: string }[]
    const more = Number(d['more']) || 0
    const leave = alertLink(d['token'], 'unsubscribe')
    return {
      subject: articles.length ? `New in ${d['journal']}: ${articles[0]!.title}` : `Updates from ${d['journal']}`,
      headers: { 'List-Unsubscribe': `<${leave}>` },
      html: `<h2>${escapeHtml(d['journal'])}</h2>
${articles.length ? `<h3>New articles</h3><ul>${articles.map(a => `<li><a href="${escapeHtml(a.url)}">${escapeHtml(a.title)}</a><br>${escapeHtml(a.authors)}</li>`).join('')}</ul>` : ''}
${more ? `<p>and ${more} more.</p>` : ''}
${notices.length ? `<h3>Corrections and retractions</h3><ul>${notices.map(n => `<li>${escapeHtml(NOTICE_NAME[n.type] ?? 'Notice')}: <a href="${escapeHtml(n.url)}">${escapeHtml(n.article)}</a></li>`).join('')}</ul>` : ''}
<p style="font-size:12px">You asked for these emails. <a href="${escapeHtml(leave)}">Stop them</a>.</p>`,
    }
  },
  USER_INVITED: (d) => ({
    subject: 'You have been invited to PubFlow',
    html: `<h2>Welcome to PubFlow${d['firstName'] ? `, ${escapeHtml(d['firstName'])}` : ''}!</h2>
<p>You have been invited to join as a <strong>${escapeHtml(String(d['role'] ?? '').replace(/_/g,' '))}</strong>.</p>
<p>Check your inbox for a separate email from Keycloak to set your password, then sign in at:</p>
<p><a href="${APP}/dashboard">${APP}/dashboard</a></p>
<p>If you did not expect this invitation, you can safely ignore this email.</p>`,
  }),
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
    case 'SUBMISSION_RECEIVED': {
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

    case 'REVISION_REQUESTED':
    case 'PROOF_READY':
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

  const tpl = TEMPLATES[d.template]
  if (!tpl) { console.warn(`Unknown template: ${d.template}`); return }

  const { subject, html, headers } = tpl(d.data as Record<string,unknown>)

  // allSettled, not all: one bad recipient must not blow up the whole batch.
  // On partial failure we narrow the job's own `to` list to just the
  // failures before throwing, so BullMQ's retry re-sends only to those
  // recipients instead of duplicating mail to everyone who already got it.
  const results = await Promise.allSettled(recipients.map((to) =>
    transport.sendMail({ from: process.env.SMTP_FROM ?? 'noreply@pubflow.local', to, subject, html, ...(headers ? { headers } : {}) })
  ))
  const failed = recipients.filter((_, i) => results[i]?.status === 'rejected')

  if (failed.length) {
    console.error(`[Notification] ${d.template}: failed for ${failed.length}/${recipients.length} recipient(s)`)
    await job.updateData({ ...d, to: failed })
    throw new Error(`Failed to send ${d.template} to: ${failed.join(', ')}`)
  }

  console.info(`✅ [Notification] ${d.template} sent to ${recipients.length} recipient(s)`)
}
