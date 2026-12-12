// ── Article alerts ───────────────────────────────────────
// Emails confirmed subscribers a journal's new articles and notices. Run
// daily by the scheduler; weekly subscribers get theirs every seven days.
// Nothing new, nothing sent.
import type { Queue } from 'bullmq'
import { articleUrl } from '@pubflow/types'
import { prisma } from '../lib/prisma.js'

const DAY = 86_400_000
// A little short of the full period, so a run that starts early counts.
const GAP = { DAILY: 0.8 * DAY, WEEKLY: 6.8 * DAY }
const PENDING_DAYS = 7
const MAX_ARTICLES = 30

export async function sendArticleAlerts(
  queue: Pick<Queue, 'add'>, now = new Date(),
  appUrl = process.env.APP_URL ?? 'http://localhost:3000',
  // Tests keep to their own journal.
  only: { publicationId?: string } = {},
) {
  // Never confirmed: forget the address.
  await prisma.alertSubscription.deleteMany({
    where: { ...only, confirmedAt: null, requestedAt: { lt: new Date(now.getTime() - PENDING_DAYS * DAY) } },
  })
  const subs = await prisma.alertSubscription.findMany({
    where: { ...only, confirmedAt: { not: null }, publication: { status: 'ACTIVE' } },
    include: { publication: { select: { title: true, tenant: { select: { slug: true } } } } },
  })

  // Subscribers of one journal who last heard at the same time share a list.
  const cache = new Map<string, Promise<{ articles: unknown[]; more: number; notices: unknown[] }>>()
  const newsSince = (publicationId: string, slug: string, since: Date) => {
    const key = `${publicationId}|${since.getTime()}`
    if (!cache.has(key)) cache.set(key, (async () => {
      const window = { gt: since, lte: now }
      const [articles, total, notices] = await Promise.all([
        prisma.submission.findMany({
          where: { publicationId, status: 'PUBLISHED', publishedAt: window },
          select: { id: true, title: true, doi: true, coAuthors: true, author: { select: { firstName: true, lastName: true } } },
          orderBy: { publishedAt: 'desc' }, take: MAX_ARTICLES,
        }),
        prisma.submission.count({ where: { publicationId, status: 'PUBLISHED', publishedAt: window } }),
        prisma.articleNotice.findMany({
          where: { publishedAt: window, submission: { publicationId, status: 'PUBLISHED' } },
          select: { id: true, type: true, title: true, submission: { select: { id: true, doi: true, title: true } } },
          orderBy: { publishedAt: 'desc' }, take: MAX_ARTICLES,
        }),
      ])
      return {
        more: total - articles.length,
        articles: articles.map(a => ({
          title: a.title,
          authors: [
            [a.author.firstName, a.author.lastName].filter(Boolean).join(' '),
            ...(Array.isArray(a.coAuthors) ? a.coAuthors : []).map(c => String((c as { name?: unknown } | null)?.name ?? '')),
          ].filter(Boolean).join(', '),
          url: articleUrl(appUrl, slug, a),
        })),
        notices: notices.map(n => ({ type: n.type, title: n.title, article: n.submission.title, url: `${articleUrl(appUrl, slug, n.submission)}#notice-${n.id}` })),
      }
    })())
    return cache.get(key)!
  }

  let sent = 0
  for (const s of subs) {
    if (s.lastSentAt && now.getTime() - s.lastSentAt.getTime() < GAP[s.frequency]) continue
    try {
      const news = await newsSince(s.publicationId, s.publication.tenant.slug, s.lastSentAt ?? s.confirmedAt!)
      if (!news.articles.length && !news.notices.length) continue
      // The job id stops a second send if marking it below fails.
      await queue.add('article-alert', {
        type: 'NOTIFICATION', to: [s.email], template: 'ARTICLE_ALERT',
        data: { journal: s.publication.title, publicationId: s.publicationId, token: s.token, ...news },
      }, { jobId: `alert-${s.id}-${now.toISOString().slice(0, 10)}` })
      await prisma.alertSubscription.updateMany({ where: { id: s.id }, data: { lastSentAt: now } })
      sent++
    } catch (err) {
      console.error(`[alerts] Subscription ${s.id} failed:`, err)
    }
  }
  return sent
}
