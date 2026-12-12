// What follows a correction, expression of concern or retraction: everyone
// involved is told, and Crossref is (so Crossmark shows it wherever the
// paper is read). Readers hear through article alerts.
import type { Queue } from 'bullmq'
import type { PrismaClient } from '@pubflow/db'
import { z } from 'zod'
import { articleUrl } from './public-url.js'
import { crossrefDeposit } from './crossref.js'

const UPDATE_TYPE = { CORRECTION: 'correction', EXPRESSION_OF_CONCERN: 'expression_of_concern', RETRACTION: 'retraction' } as const

function load(prisma: PrismaClient, noticeId: string) {
  return prisma.articleNotice.findUniqueOrThrow({
    where: { id: noticeId },
    include: {
      submission: {
        select: {
          id: true, title: true, doi: true, coAuthors: true, tenantId: true,
          author: { select: { email: true } },
          publication: { select: { title: true, issn: true } },
          issue: { select: { volume: true, number: true, year: true, title: true, isSpecial: true, publishedAt: true } },
          tenant: { select: { slug: true, settings: true } },
        },
      },
    },
  })
}

export async function announceNotice(prisma: PrismaClient, notifications: Pick<Queue, 'add'>, noticeId: string): Promise<void> {
  const n = await load(prisma, noticeId)
  const sub = n.submission
  const editors = await prisma.user.findMany({
    where: { tenantId: sub.tenantId, role: { in: ['EDITOR_IN_CHIEF', 'MANAGING_EDITOR'] }, status: 'ACTIVE' },
    select: { email: true },
  })
  const coAuthors = (Array.isArray(sub.coAuthors) ? sub.coAuthors : []).map(c => (c as { email?: unknown } | null)?.email)
  // Co-author addresses are free text, and one bad one would sink the job.
  const to = new Set([sub.author.email, ...coAuthors, ...editors.map(e => e.email)]
    .flatMap(e => { const ok = z.string().trim().toLowerCase().email().safeParse(e); return ok.success ? [ok.data] : [] }))
  await notifications.add(`notice-${n.id}`, {
    type: 'NOTIFICATION', to: [...to], template: 'NOTICE_PUBLISHED',
    data: {
      submissionId: sub.id, articleTitle: sub.title, journal: sub.publication.title, noticeType: n.type, title: n.title, body: n.body,
      url: process.env.APP_URL ? articleUrl(process.env.APP_URL, sub.tenant.slug, sub) : null,
    },
  })
}

/** Registers the notice's own DOI, marked as updating the article's. */
export async function depositNotice(prisma: PrismaClient, noticeId: string): Promise<void> {
  const n = await load(prisma, noticeId)
  const sub = n.submission
  const settings = sub.tenant.settings
  if (!sub.doi || !settings?.enableDoiRegistration || !settings.doiPrefix) return
  const save = (crossref: string, doi?: string) =>
    prisma.articleNotice.update({ where: { id: n.id }, data: { crossref, ...(doi ? { doi } : {}) } })

  const loginId = settings.crossrefLoginId ?? process.env.CROSSREF_LOGIN_ID
  const loginPassword = settings.crossrefLoginPassword ?? process.env.CROSSREF_LOGIN_PASSWORD
  const policyDoi = process.env.CROSSMARK_POLICY_DOI
  const appUrl = process.env.APP_URL
  if (!policyDoi || !appUrl) { await save('NOT_SET_UP'); return }

  const doi = `${settings.doiPrefix}/${n.publishedAt.getFullYear()}.n${n.id.slice(0, 8)}`
  try {
    const r = await crossrefDeposit(prisma, {
      tenantId: sub.tenantId, tenantSlug: sub.tenant.slug,
      subject: { type: 'submission', id: sub.id },
      creds: {
        loginId, loginPassword,
        depositorName: sub.publication.title,
        depositorEmail: process.env.CROSSREF_DEPOSITOR_EMAIL ?? process.env.SMTP_FROM ?? 'noreply@pubflow.local',
      },
      issue: {
      doiPrefix: settings.doiPrefix,
      journalTitle: sub.publication.title, issn: sub.publication.issn,
      volume: sub.issue?.volume, number: sub.issue?.number, title: sub.issue?.title, isSpecial: sub.issue?.isSpecial,
      year: sub.issue?.year ?? n.publishedAt.getFullYear(), publishedAt: sub.issue?.publishedAt ?? n.publishedAt,
      articles: [{
        doi, title: n.title, firstName: '', lastName: '', coAuthors: [],
        resourceUrl: `${articleUrl(appUrl, sub.tenant.slug, sub)}#notice-${n.id}`,
        pubDate: n.publishedAt,
        updates: { type: UPDATE_TYPE[n.type], doi: sub.doi, policyDoi },
      }],
      },
    })
    // Off: no Crossref login on a live site. Mock: nothing really left PubFlow.
    if (r.mode === 'off') { await save('NOT_SET_UP'); return }
    if (!r.ok) console.warn(`[CrossRef] Notice ${n.id}: ${r.error}`)
    await save(r.ok ? (r.mode === 'mock' ? 'MOCK' : 'SENT') : 'FAILED', r.ok ? doi : undefined)
  } catch (err) {
    console.error(`[CrossRef] Notice ${n.id}:`, err instanceof Error ? err.message : err)
    await save('FAILED')
  }
}
