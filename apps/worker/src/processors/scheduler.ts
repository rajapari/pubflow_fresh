import type { Job } from 'bullmq'
import { Queue } from 'bullmq'
import { QUEUES } from '@pubflow/types'
import { prisma } from '../lib/prisma.js'
import { sendArticleAlerts } from './article-alerts.js'

// Send a reminder if due within this many days
const REMIND_BEFORE_DAYS = 3
// Don't re-remind a reviewer more often than this
const MIN_REMINDER_GAP_DAYS = 6

function getConnection() {
  const url = process.env.REDIS_URL ?? 'redis://localhost:6379/0'
  try {
    const p = new URL(url)
    return {
      host:     p.hostname || 'localhost',
      port:     Number(p.port) || 6379,
      password: p.password || undefined,
      db:       Number(p.pathname?.replace('/', '') || 0),
      maxRetriesPerRequest: null as null,
      enableReadyCheck: false,
    }
  } catch {
    return { host: 'localhost', port: 6379, password: undefined, db: 0,
             maxRetriesPerRequest: null as null, enableReadyCheck: false }
  }
}

function formatDate(d: Date): string {
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })
}

// Module-level singleton, matching every other processor's pattern —
// creating a fresh Queue (and its Redis connection) on every scheduler run
// is a connection leak.
const notifQueue = new Queue(QUEUES.NOTIFICATION, { connection: getConnection() })

/** Authors with copyediting questions unanswered for three days, then weekly. */
export async function remindAuthors(now = new Date()) {
  const ago = (days: number) => new Date(now.getTime() - days * 86_400_000)
  const due = await prisma.authorQuery.findMany({
    where: {
      status: 'OPEN', sentAt: { lte: ago(3) },
      submission: { status: 'COPY_EDITING' },
      OR: [{ lastReminderSentAt: null }, { lastReminderSentAt: { lte: ago(MIN_REMINDER_GAP_DAYS) } }],
    },
    select: { id: true, submissionId: true, submission: { select: { title: true, author: { select: { email: true } } } } },
  })
  const papers = new Map<string, typeof due>()
  for (const q of due) papers.set(q.submissionId, [...(papers.get(q.submissionId) ?? []), q])
  for (const [submissionId, qs] of papers) {
    // Queued before it is marked, as for reviews below.
    await notifQueue.add(`author-queries-${submissionId}-${now.getTime()}`, {
      type: 'NOTIFICATION', to: [qs[0]!.submission.author.email], template: 'AUTHOR_QUERIES',
      data: { submissionId, title: qs[0]!.submission.title, count: qs.length, reminder: true },
    })
    await prisma.authorQuery.updateMany({ where: { id: { in: qs.map(q => q.id) } }, data: { lastReminderSentAt: now } })
  }
  return papers.size
}

export async function schedulerProcessor(_job: Job) {
  // One kind of reminder failing must not stop the other.
  try { await remindAuthors() } catch (err) { console.error('[scheduler] author reminders failed:', err) }
  try { await sendArticleAlerts(notifQueue) } catch (err) { console.error('[scheduler] article alerts failed:', err) }
  return remindReviewers()
}

async function remindReviewers() {
  const now          = new Date()
  const soonCutoff   = new Date(now.getTime() + REMIND_BEFORE_DAYS * 86_400_000)
  const minGapCutoff = new Date(now.getTime() - MIN_REMINDER_GAP_DAYS * 86_400_000)

  // Reviews that are active, have a due date ≤ (now + REMIND_BEFORE_DAYS), and
  // haven't been reminded recently.
  const reviews = await prisma.review.findMany({
    where: {
      status: { in: ['INVITED', 'ACCEPTED', 'IN_PROGRESS'] },
      dueAt:  { lte: soonCutoff },
      OR: [
        { lastReminderSentAt: null },
        { lastReminderSentAt: { lte: minGapCutoff } },
      ],
    },
    select: {
      id:           true,
      submissionId: true,
      dueAt:        true,
      status:       true,
      reviewer:     { select: { email: true } },
      submission:   { select: { title: true } },
    },
  })

  if (!reviews.length) {
    console.info('[scheduler] No reviews need reminders today')
    return { sent: 0, markedOverdue: 0 }
  }

  let sent = 0
  let markedOverdue = 0

  for (const review of reviews) {
    const isOverdue  = !!review.dueAt && review.dueAt < now
    const dueDateStr = review.dueAt ? formatDate(review.dueAt) : '(no due date)'

    // Enqueue BEFORE marking lastReminderSentAt: if this review's enqueue
    // throws (e.g. a Redis blip), we must not have already recorded it as
    // reminded — otherwise it silently drops out of every future run's
    // candidate set and the reviewer never gets nudged. Enqueuing twice on a
    // retry is harmless; silently skipping a reminder forever is not.
    await notifQueue.add(`reminder-${review.id}-${Date.now()}`, {
      type:     'NOTIFICATION',
      to:       [review.reviewer.email],
      template: 'REVIEW_REMINDER',
      data: {
        submissionId: review.submissionId,
        title:        review.submission.title,
        dueDate:      dueDateStr,
        isOverdue,
      },
    })

    // Transition status to OVERDUE when past due
    if (isOverdue) {
      await prisma.review.update({
        where: { id: review.id },
        data:  { status: 'OVERDUE', lastReminderSentAt: now },
      })
      markedOverdue++
    } else {
      await prisma.review.update({
        where: { id: review.id },
        data:  { lastReminderSentAt: now },
      })
    }

    sent++
  }

  console.info(`[scheduler] Review reminders: ${sent} sent, ${markedOverdue} marked OVERDUE`)
  return { sent, markedOverdue }
}
