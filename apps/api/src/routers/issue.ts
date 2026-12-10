import { z } from 'zod'
import { TRPCError } from '@trpc/server'
import { router, protectedProcedure, productionProcedure, inHouseProductionProcedure, chiefEditorProcedure } from '../trpc/procedures.js'
import { QUEUES, NO_SUBMISSION_LIST_ROLES, IssueCoverJobSchema } from '@pubflow/types'
import { articleUrl } from '../lib/public-url.js'
import { depositToCrossRef, type CrossRefArticle } from '../lib/crossref.js'
import { depositToPubMed } from '../lib/pubmed.js'
import { submitToLulu } from '../lib/printod.js'
import { dispatchStageBots } from '../lib/bot-dispatch.js'
import { publishValidationProblems } from '../lib/proof-gates.js'

// Issue contents (titles, authors, manuscripts of every article, published
// ones included) are for the publisher's own staff, not vendors. Authors, reviewers and guest editors
// (whose access is limited to their own special issue) are kept out; guest
// editors use myGuestIssues instead.
const NO_ISSUE_CONTENTS = new Set<string>([...NO_SUBMISSION_LIST_ROLES, 'AUTHOR', 'CO_AUTHOR', 'PEER_REVIEWER', 'GUEST_EDITOR'])
function assertIssueReader(user: { role: string; vendorId?: string | null }) {
  if (user.vendorId || NO_ISSUE_CONTENTS.has(user.role)) throw new TRPCError({ code: 'FORBIDDEN' })
}

const SpecialFields = {
  isSpecial:            z.boolean().optional(),
  acceptingSubmissions: z.boolean().optional(),
  description:          z.string().max(5000).nullable().optional(),
  submissionDeadline:   z.coerce.date().nullable().optional(),
}

export const issueRouter = router({
  // ── Issue Assembler (Stage 12) ─────────────────────────

  // Set the reading order of articles inside an issue. Pass the full ordered
  // list of submission ids; each gets issueOrder = its position (1-based).
  setArticleOrder: inHouseProductionProcedure
    .input(z.object({
      issueId: z.string().uuid(),
      submissionIds: z.array(z.string().uuid()).min(1),
    }))
    .mutation(async ({ ctx, input }) => {
      const { user, prisma } = ctx
      const issue = await prisma.issue.findFirst({
        where: { id: input.issueId, publication: { tenantId: user.tenantId } },
        include: { submissions: { select: { id: true } } },
      })
      if (!issue) throw new TRPCError({ code: 'NOT_FOUND' })

      const inIssue = new Set(issue.submissions.map((s) => s.id))
      const unknown = input.submissionIds.filter((id) => !inIssue.has(id))
      if (unknown.length)
        throw new TRPCError({ code: 'BAD_REQUEST', message: `Submissions not in this issue: ${unknown.join(', ')}` })

      await prisma.$transaction(
        input.submissionIds.map((id, i) =>
          prisma.submission.update({ where: { id }, data: { issueOrder: i + 1 } }),
        ),
      )
      return { ordered: input.submissionIds.length }
    }),

  // Queue the Issue Assembler bot: ToC + article PDFs → one issue PDF.
  assemble: inHouseProductionProcedure
    .input(z.object({
      issueId: z.string().uuid(),
      pdfFormat: z.enum(['PDF_WEB', 'PDF_PRINT']).default('PDF_WEB'),
    }))
    .mutation(async ({ ctx, input }) => {
      const { user, prisma, queues } = ctx
      const issue = await prisma.issue.findFirst({
        where: { id: input.issueId, publication: { tenantId: user.tenantId } },
        include: { submissions: { select: { id: true } } },
      })
      if (!issue) throw new TRPCError({ code: 'NOT_FOUND' })
      if (issue.submissions.length === 0)
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Issue has no assigned articles' })

      await queues[QUEUES.ISSUE].add('assemble-issue', {
        type: 'ISSUE_ASSEMBLY',
        issueId: input.issueId,
        pdfFormat: input.pdfFormat,
      })
      return { queued: true, articles: issue.submissions.length }
    }),

  // Presigned link to the compiled issue PDF (null-safe status included).
  getCompiledPdf: protectedProcedure
    .input(z.object({ issueId: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      assertIssueReader(ctx.user)
      const issue = await ctx.prisma.issue.findFirst({
        where: { id: input.issueId, publication: { tenantId: ctx.user.tenantId } },
        select: { compiledPdfKey: true, compiledAt: true, compileError: true },
      })
      if (!issue) throw new TRPCError({ code: 'NOT_FOUND' })
      if (!issue.compiledPdfKey)
        return { url: null, compiledAt: null, compileError: issue.compileError }
      const url = await ctx.minio.client.presignedGetObject(ctx.minio.bucket, issue.compiledPdfKey, 900)
      return { url, compiledAt: issue.compiledAt, compileError: issue.compileError }
    }),


  // Queue the print cover: back, spine and front on one sheet.
  makeCover: inHouseProductionProcedure
    .input(IssueCoverJobSchema.omit({ type: true }))
    .mutation(async ({ ctx, input }) => {
      const issue = await ctx.prisma.issue.findFirst({
        where: { id: input.issueId, publication: { tenantId: ctx.user.tenantId } },
        select: { id: true, compiledPdfKey: true },
      })
      if (!issue) throw new TRPCError({ code: 'NOT_FOUND' })
      if (!input.pages && !issue.compiledPdfKey)
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Put the issue together first, or enter the number of pages' })
      await ctx.prisma.issue.update({ where: { id: issue.id }, data: { coverReport: { status: 'pending' } } })
      await ctx.queues[QUEUES.ISSUE].add('issue-cover', { ...input, type: 'ISSUE_COVER' })
      return { queued: true }
    }),

  // The printer's files: the issue PDF and its cover.
  printFiles: protectedProcedure
    .input(z.object({ issueId: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      assertIssueReader(ctx.user)
      const issue = await ctx.prisma.issue.findFirst({
        where: { id: input.issueId, publication: { tenantId: ctx.user.tenantId } },
        select: { compiledPdfKey: true, compiledAt: true, compileError: true, coverReport: true },
      })
      if (!issue) throw new TRPCError({ code: 'NOT_FOUND' })
      const cover = issue.coverReport as {
        status: 'pending' | 'done' | 'error'; error?: string; key?: string
        pages?: number; spineMm?: number; widthMm?: number; heightMm?: number; warnings?: string[]
      } | null
      const sign = (key?: string | null) => (key ? ctx.minio.client.presignedGetObject(ctx.minio.bucket, key, 900) : null)
      return {
        issueUrl: await sign(issue.compiledPdfKey),
        compiledAt: issue.compiledAt?.toISOString() ?? null,
        compileError: issue.compileError,
        coverUrl: await sign(cover?.status === 'done' ? cover.key : null),
        cover: cover ? { ...cover, key: undefined, warnings: cover.warnings ?? [] } : null,
      }
    }),

  list: protectedProcedure
    .input(z.object({ publicationId: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      assertIssueReader(ctx.user)
      const pub = await ctx.prisma.publication.findFirst({
        where: { id: input.publicationId, tenantId: ctx.user.tenantId },
      })
      if (!pub) throw new TRPCError({ code: 'NOT_FOUND' })

      return ctx.prisma.issue.findMany({
        where:   { publicationId: input.publicationId },
        include: {
          submissions: {
            select: { id: true, title: true, status: true, authorId: true,
                      author: { select: { firstName: true, lastName: true } } },
          },
          guestEditors: { include: { user: { select: { id: true, firstName: true, lastName: true, email: true } } } },
          _count: { select: { submissions: true, targeted: true } },
        },
        orderBy: [{ year: 'desc' }, { volume: 'desc' }, { number: 'desc' }],
      })
    }),

  byId: protectedProcedure
    .input(z.object({ id: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      assertIssueReader(ctx.user)
      const issue = await ctx.prisma.issue.findUnique({
        where: { id: input.id },
        include: {
          publication: { select: { id: true, title: true, tenantId: true } },
          submissions: {
            include: {
              author:      { select: { id: true, firstName: true, lastName: true } },
              manuscripts: { where: { isLatest: true }, take: 1 },
            },
            orderBy: { createdAt: 'asc' },
          },
        },
      })
      if (!issue) throw new TRPCError({ code: 'NOT_FOUND' })
      if (issue.publication.tenantId !== ctx.user.tenantId) throw new TRPCError({ code: 'FORBIDDEN' })
      return issue
    }),

  create: inHouseProductionProcedure
    .input(z.object({
      publicationId: z.string().uuid(),
      volume:        z.number().int().positive().optional(),
      number:        z.number().int().positive().optional(),
      year:          z.number().int().min(1900).max(2100),
      title:         z.string().max(500).optional(),
      ...SpecialFields,
    }))
    .mutation(async ({ ctx, input }) => {
      const pub = await ctx.prisma.publication.findFirst({
        where: { id: input.publicationId, tenantId: ctx.user.tenantId },
      })
      if (!pub) throw new TRPCError({ code: 'NOT_FOUND' })

      return ctx.prisma.issue.create({ data: input })
    }),

  update: inHouseProductionProcedure
    .input(z.object({
      id:     z.string().uuid(),
      volume: z.number().int().positive().optional(),
      number: z.number().int().positive().optional(),
      year:   z.number().int().min(1900).max(2100).optional(),
      title:  z.string().max(500).optional(),
      ...SpecialFields,
    }))
    .mutation(async ({ ctx, input }) => {
      const issue = await ctx.prisma.issue.findUnique({
        where: { id: input.id },
        include: { publication: { select: { tenantId: true } } },
      })
      if (!issue) throw new TRPCError({ code: 'NOT_FOUND' })
      if (issue.publication.tenantId !== ctx.user.tenantId) throw new TRPCError({ code: 'FORBIDDEN' })

      const { id, ...data } = input
      // Once articles are out, the issue's identity is fixed. A special
      // issue's call can still be changed, extended or closed.
      const CALL_FIELDS = ['acceptingSubmissions', 'description', 'submissionDeadline']
      if (issue.publishedAt && Object.entries(data).some(([k, v]) => v !== undefined && !CALL_FIELDS.includes(k)))
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Cannot edit a published issue' })

      return ctx.prisma.issue.update({ where: { id }, data })
    }),

  // ── Special issues ─────────────────────────────────────

  // Chief editors name the guest editors of a special issue. Each must hold
  // the GUEST_EDITOR role; they then see only manuscripts submitted to it.
  setGuestEditors: chiefEditorProcedure
    .input(z.object({ issueId: z.string().uuid(), userIds: z.array(z.string().uuid()).max(20) }))
    .mutation(async ({ ctx, input }) => {
      const issue = await ctx.prisma.issue.findFirst({
        where: { id: input.issueId, publication: { tenantId: ctx.user.tenantId } },
        select: { id: true, isSpecial: true },
      })
      if (!issue) throw new TRPCError({ code: 'NOT_FOUND' })
      if (!issue.isSpecial && input.userIds.length)
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Guest editors can only be named for a special issue' })
      const ids = [...new Set(input.userIds)]
      const users = await ctx.prisma.user.findMany({
        where: { id: { in: ids }, tenantId: ctx.user.tenantId },
        select: { id: true, role: true },
      })
      if (users.length !== ids.length) throw new TRPCError({ code: 'NOT_FOUND', message: 'User not found' })
      const wrong = users.filter(u => u.role !== 'GUEST_EDITOR')
      if (wrong.length)
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Only users with the Guest Editor role can be named' })
      await ctx.prisma.$transaction([
        ctx.prisma.issueGuestEditor.deleteMany({ where: { issueId: issue.id } }),
        ...ids.map(userId => ctx.prisma.issueGuestEditor.create({ data: { issueId: issue.id, userId } })),
      ])
      return { guestEditors: ids.length }
    }),

  // Special issues an author can submit to right now (shown on the
  // submission form).
  openSpecialIssues: protectedProcedure
    .input(z.object({ publicationId: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      return ctx.prisma.issue.findMany({
        where: {
          publicationId: input.publicationId,
          publication: { tenantId: ctx.user.tenantId },
          isSpecial: true, acceptingSubmissions: true,
          OR: [{ submissionDeadline: null }, { submissionDeadline: { gt: new Date() } }],
        },
        select: { id: true, title: true, description: true, submissionDeadline: true, volume: true, number: true, year: true },
        orderBy: { createdAt: 'desc' },
      })
    }),

  // The special issues the calling guest editor looks after.
  myGuestIssues: protectedProcedure.query(async ({ ctx }) => {
    if (ctx.user.role !== 'GUEST_EDITOR') return []
    return ctx.prisma.issue.findMany({
      where: { guestEditors: { some: { userId: ctx.user.id } }, publication: { tenantId: ctx.user.tenantId } },
      select: {
        id: true, title: true, description: true, submissionDeadline: true, acceptingSubmissions: true,
        publishedAt: true, year: true,
        publication: { select: { id: true, title: true } },
      },
      orderBy: { createdAt: 'desc' },
    })
  }),

  assignSubmission: inHouseProductionProcedure
    .input(z.object({
      issueId:      z.string().uuid(),
      submissionId: z.string().uuid(),
    }))
    .mutation(async ({ ctx, input }) => {
      const issue = await ctx.prisma.issue.findUnique({
        where:   { id: input.issueId },
        include: { publication: { select: { tenantId: true } } },
      })
      if (!issue) throw new TRPCError({ code: 'NOT_FOUND' })
      if (issue.publication.tenantId !== ctx.user.tenantId) throw new TRPCError({ code: 'FORBIDDEN' })

      const sub = await ctx.prisma.submission.findFirst({
        where: { id: input.submissionId, tenantId: ctx.user.tenantId },
      })
      if (!sub) throw new TRPCError({ code: 'NOT_FOUND', message: 'Submission not found' })
      if (!['APPROVED', 'PROOF_REVIEW', 'PUBLISHED'].includes(sub.status))
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Only APPROVED or later submissions can be assigned to an issue' })

      return ctx.prisma.submission.update({
        where: { id: input.submissionId },
        data:  { issueId: input.issueId },
      })
    }),

  removeSubmission: inHouseProductionProcedure
    .input(z.object({
      issueId:      z.string().uuid(),
      submissionId: z.string().uuid(),
    }))
    .mutation(async ({ ctx, input }) => {
      const issue = await ctx.prisma.issue.findUnique({
        where:   { id: input.issueId },
        include: { publication: { select: { tenantId: true } } },
      })
      if (!issue) throw new TRPCError({ code: 'NOT_FOUND' })
      if (issue.publication.tenantId !== ctx.user.tenantId) throw new TRPCError({ code: 'FORBIDDEN' })
      const sub = await ctx.prisma.submission.findFirst({
        where: { id: input.submissionId, issueId: input.issueId, tenantId: ctx.user.tenantId },
        select: { status: true },
      })
      if (!sub) throw new TRPCError({ code: 'NOT_FOUND', message: 'That article is not in this issue' })
      if (sub.status === 'PUBLISHED')
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'A published article stays in its issue' })

      return ctx.prisma.submission.update({
        where: { id: input.submissionId },
        data:  { issueId: null },
      })
    }),

  // Publishes the issue's approved articles. May be run again later: papers
  // approved since (e.g. late in a special issue's call) join the same issue,
  // and those already out are left alone.
  publish: chiefEditorProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      const { user, prisma, queues } = ctx

      const issue = await prisma.issue.findUnique({
        where:   { id: input.id },
        include: {
          publication: { select: { tenantId: true, title: true, issn: true } },
          submissions: { include: { author: { select: { id: true, email: true, firstName: true, lastName: true, orcid: true } } } },
        },
      })
      if (!issue) throw new TRPCError({ code: 'NOT_FOUND' })
      if (issue.publication.tenantId !== user.tenantId) throw new TRPCError({ code: 'FORBIDDEN' })
      if (!issue.submissions.length)
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Issue has no submissions' })

      const approved = issue.submissions.filter(s => s.status === 'APPROVED')
      if (!approved.length) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: issue.publishedAt
            ? 'Every article in this issue that is ready is already published'
            : 'No APPROVED submissions to publish',
        })
      }

      // The JATS XML/EPUB validator's report used to be written and never
      // read, so an article whose XML failed validation could still be
      // published and deposited.
      const problems = await publishValidationProblems(prisma, approved)
      if (problems.length) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: `Can't publish this issue yet: ${problems.slice(0, 5).join('; ')}${problems.length > 5 ? `; and ${problems.length - 5} more` : ''}.`,
        })
      }

      const now = new Date()

      // Resolve DOI prefix and CrossRef credentials if DOI registration is enabled
      const settings = await prisma.tenantSettings.findUnique({ where: { tenantId: user.tenantId } })
      const doiEnabled = !!(settings?.enableDoiRegistration && settings?.doiPrefix)
      const year = now.getFullYear()

      // Build DOI strings before the transaction so we can include them
      const doiMap = new Map<string, string>()
      if (doiEnabled) {
        for (const sub of approved) {
          doiMap.set(sub.id, sub.doi ?? `${settings!.doiPrefix}/${year}.${sub.id.slice(0, 8)}`)
        }
      }

      // All APPROVED submissions → PUBLISHED. Each is claimed by its status,
      // so a double click (or a paper sent back meanwhile) can't publish,
      // notify or deposit anything twice. The issue keeps the date of its
      // first round.
      const publishable = await prisma.$transaction(async (tx) => {
        await tx.issue.updateMany({ where: { id: input.id, publishedAt: null }, data: { publishedAt: now } })
        const done: typeof approved = []
        for (const sub of approved) {
          const { count } = await tx.submission.updateMany({
            where: { id: sub.id, status: 'APPROVED', issueId: input.id },
            data:  { status: 'PUBLISHED', publishedAt: now, doi: doiMap.get(sub.id) },
          })
          if (!count) continue
          await tx.workflowLog.create({ data: {
            submissionId: sub.id,
            fromStatus:  'APPROVED',
            toStatus:    'PUBLISHED',
            performedBy: user.id,
            note: `Published in issue: ${issue.title || [issue.volume && `Vol. ${issue.volume}`, issue.number && `No. ${issue.number}`, issue.year].filter(Boolean).join(' ')}`,
          } })
          done.push(sub)
        }
        if (!done.length)
          throw new TRPCError({ code: 'CONFLICT', message: 'These articles have just been published. Reload the page.' })
        return done
      }, { timeout: 30_000 })

      // Orchestrator contract: every transition-performing mutation dispatches
      // stage bots for the target status (was missing here — gap fix; bulk
      // issue-publish is the only real UI path to PUBLISHED, so this used to
      // mean the promo-kit bot and the archival-deposit seam never ran for
      // any article actually published through the product).
      await Promise.all(
        publishable.map(sub => dispatchStageBots(prisma, queues, sub.id, 'PUBLISHED')),
      )

      // Queue PUBLISHED notifications for each author
      await Promise.all(
        publishable.map(sub =>
          queues[QUEUES.NOTIFICATION].add(`published-${sub.id}`, {
            type: 'NOTIFICATION',
            to:   [sub.author.email],
            template: 'PUBLISHED',
            data: { submissionId: sub.id, title: sub.title },
          })
        )
      )

      // Attempt CrossRef metadata deposit (non-blocking — don't fail publish if this errors)
      if (doiEnabled) {
        const loginId  = settings!.crossrefLoginId    ?? process.env.CROSSREF_LOGIN_ID
        const loginPwd = settings!.crossrefLoginPassword ?? process.env.CROSSREF_LOGIN_PASSWORD

        // A DOI must lead to the article's real page, so never guess the site.
        const appUrl = process.env.APP_URL
        const owner  = await prisma.tenant.findUnique({ where: { id: user.tenantId }, select: { slug: true } })

        if (loginId && loginPwd && appUrl && owner) {
          const testMode = process.env.CROSSREF_TEST_MODE !== 'false'

          const articles: CrossRefArticle[] = publishable
            .filter(sub => doiMap.has(sub.id))
            .map(sub => ({
              doi:         doiMap.get(sub.id)!,
              title:       sub.title,
              firstName:   sub.author.firstName ?? '',
              lastName:    sub.author.lastName  ?? '',
              orcid:       (sub.author as any).orcid ?? null,
              coAuthors:   (Array.isArray((sub as any).coAuthors) ? (sub as any).coAuthors : []) as Array<{ name: string; orcid?: string }>,
              resourceUrl: articleUrl(appUrl, owner.slug, { id: sub.id, doi: doiMap.get(sub.id) }),
              pubDate:     now,
            }))

          depositToCrossRef(
            {
              doiPrefix:    settings!.doiPrefix!,
              journalTitle: issue.publication.title,
              issn:         (issue.publication as any).issn ?? null,
              volume:       issue.volume,
              number:       issue.number,
              year:         issue.year,
              title:        issue.title,
              isSpecial:    issue.isSpecial,
              publishedAt:  issue.publishedAt ?? now,
              articles,
            },
            {
              loginId,
              loginPassword: loginPwd,
              depositorName:  issue.publication.title,
              depositorEmail: process.env.CROSSREF_DEPOSITOR_EMAIL ?? process.env.SMTP_FROM ?? 'noreply@pubflow.local',
              testMode,
            },
          )
            .then(r => {
              if (r.queued) {
                console.info(`[CrossRef] Deposit queued — batch ${r.batchId}`)
              } else {
                console.warn(`[CrossRef] Deposit may have failed. Response: ${r.rawResponse.slice(0, 300)}`)
              }
            })
            .catch(err => console.error('[CrossRef] Deposit error:', err.message))
        } else {
          console.warn('[CrossRef] DOI registration enabled but not configured. Set crossrefLoginId/Password in settings or CROSSREF_LOGIN_ID/CROSSREF_LOGIN_PASSWORD env vars, and APP_URL.')
        }
      }

      // ── HTML static pages → MinIO public/ folder (non-blocking) ────────────
      const tenantData = await prisma.tenant.findUnique({
        where:  { id: user.tenantId },
        select: { slug: true },
      })
      if (tenantData?.slug) {
        const slug = tenantData.slug
        for (const sub of publishable) {
          prisma.output.findFirst({
            where: { submissionId: sub.id, format: 'HTML', status: 'COMPLETED' },
          }).then(htmlOut => {
            if (!htmlOut) return
            return ctx.minio.download(htmlOut.minioKey).then(buf =>
              ctx.minio.putObject(
                `public/${slug}/articles/${sub.id}/index.html`,
                buf,
                'text/html; charset=utf-8',
              )
            )
          }).catch(err => console.error(`[HTML-MinIO] ${sub.id}:`, err.message))
        }
      }

      // ── PubMed Central FTP deposit of JATS XML (non-blocking) ───────────
      const pmcHost = (settings as any)?.pmcFtpHost    ?? process.env.PMC_FTP_HOST
      const pmcUser = (settings as any)?.pmcFtpUsername ?? process.env.PMC_FTP_USERNAME
      const pmcPass = (settings as any)?.pmcFtpPassword ?? process.env.PMC_FTP_PASSWORD
      if (pmcHost && pmcUser && pmcPass) {
        for (const sub of publishable) {
          prisma.output.findFirst({
            where: { submissionId: sub.id, format: 'JATS_XML', status: 'COMPLETED' },
          }).then(jatsOut => {
            if (!jatsOut) return
            return ctx.minio.download(jatsOut.minioKey).then(buf =>
              depositToPubMed(
                buf.toString('utf8'),
                `pubflow_${sub.id}_${now.getFullYear()}.xml`,
                {
                  ftpHost:     pmcHost,
                  ftpUsername: pmcUser,
                  ftpPassword: pmcPass,
                  ftpPath:     (settings as any)?.pmcFtpPath ?? process.env.PMC_FTP_PATH,
                },
              )
            ).then(() => console.info(`[PubMed] Deposited ${sub.id}`))
          }).catch(err => console.error(`[PubMed] ${sub.id}:`, err.message))
        }
      }

      // ── Lulu print-on-demand (non-blocking) ─────────────────────────────
      const luluKey     = (settings as any)?.luluClientKey    ?? process.env.LULU_CLIENT_KEY
      const luluSecret  = (settings as any)?.luluClientSecret  ?? process.env.LULU_CLIENT_SECRET
      const luluPodPkg  = (settings as any)?.luluPodPackageId  ?? process.env.LULU_POD_PACKAGE_ID
      if ((settings as any)?.enablePrintOnDemand && luluKey && luluSecret && luluPodPkg) {
        for (const sub of publishable) {
          prisma.output.findFirst({
            where: { submissionId: sub.id, format: 'PDF_PRINT', status: 'COMPLETED' },
          }).then(async pdfOut => {
            if (!pdfOut) return
            const interiorUrl = await ctx.minio.client.presignedGetObject(
              ctx.minio.bucket, pdfOut.minioKey, 3600,
            )
            return submitToLulu({
              title:        sub.title,
              interiorUrl,
              contactEmail: process.env.SMTP_FROM ?? 'noreply@pubflow.local',
              externalId:   sub.id,
              creds:        { clientKey: luluKey, clientSecret: luluSecret, podPackageId: luluPodPkg },
            }).then(r => console.info(`[Lulu] Print job ${r.id} (${r.status}) for ${sub.id}`))
          }).catch(err => console.error(`[Lulu] ${sub.id}:`, err.message))
        }
      }

      return { published: publishable.length }
    }),

  // Candidate submissions (APPROVED or PROOF_REVIEW, unassigned or in this issue)
  candidates: inHouseProductionProcedure
    .input(z.object({
      issueId:       z.string().uuid(),
      publicationId: z.string().uuid(),
    }))
    .query(async ({ ctx, input }) => {
      return ctx.prisma.submission.findMany({
        where: {
          tenantId:      ctx.user.tenantId,
          publicationId: input.publicationId,
          status:        { in: ['APPROVED', 'PROOF_REVIEW'] },
          OR: [{ issueId: null }, { issueId: input.issueId }],
        },
        include: {
          author: { select: { firstName: true, lastName: true } },
        },
        orderBy: { createdAt: 'desc' },
      })
    }),
})
