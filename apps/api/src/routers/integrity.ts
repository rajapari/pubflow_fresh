// Research integrity: the screening and similarity bot reports across every
// journal of the tenant, and post-publication notices (correction,
// expression of concern, retraction) shown on the public article. Notices
// are never deleted: the scholarly record keeps them.
import { z } from 'zod'
import { TRPCError } from '@trpc/server'
import { Prisma } from '@pubflow/db'
import { QUEUES } from '@pubflow/types'
import { announceNotice, depositNotice } from '../lib/notices.js'
import { router, integrityProcedure } from '../trpc/procedures.js'

const FLAG_STATUSES = new Set(['flagged', 'warning', 'warn', 'fail', 'failed', 'concern', 'high'])
const flagged = (r: unknown): boolean =>
  !!r && typeof r === 'object' && FLAG_STATUSES.has(String((r as { status?: unknown }).status ?? '').toLowerCase())

export const integrityRouter = router({
  overview: integrityProcedure
    .input(z.object({
      publicationId: z.string().uuid().optional(),
      flaggedOnly:   z.boolean().default(false),
    }))
    .query(async ({ ctx, input }) => {
      const rows = await ctx.prisma.submission.findMany({
        where: {
          tenantId: ctx.user.tenantId,
          status:   { not: 'DRAFT' },
          ...(input.publicationId ? { publicationId: input.publicationId } : {}),
          OR: [
            { screeningReport:  { not: Prisma.AnyNull } },
            { similarityReport: { not: Prisma.AnyNull } },
            { referenceReport:  { not: Prisma.AnyNull } },
            { integrityReport:  { not: Prisma.AnyNull } },
            { notices: { some: {} } },
          ],
        },
        select: {
          id: true, title: true, status: true, doi: true, submittedAt: true,
          screeningReport: true, similarityReport: true, referenceReport: true, integrityReport: true,
          publication: { select: { id: true, title: true } },
          author:      { select: { firstName: true, lastName: true, affiliation: true } },
          notices:     { select: { id: true, type: true, title: true, publishedAt: true, crossref: true }, orderBy: { publishedAt: 'desc' } },
        },
        orderBy: { submittedAt: 'desc' },
        take: 300,
      })
      // Only 'fail' counts for references (retracted, or a DOI that doesn't
      // exist): nearly every paper has a book Crossref can't find.
      const out = rows.map(r => ({
        ...r,
        flagged: flagged(r.screeningReport) || flagged(r.similarityReport) || flagged(r.integrityReport)
          || (r.referenceReport as { status?: string } | null)?.status === 'fail',
      }))
      return input.flaggedOnly ? out.filter(r => r.flagged) : out
    }),

  // Published articles, for picking one to attach a notice to.
  published: integrityProcedure
    .input(z.object({ search: z.string().trim().max(200).optional() }))
    .query(async ({ ctx, input }) => {
      return ctx.prisma.submission.findMany({
        where: {
          tenantId: ctx.user.tenantId, status: 'PUBLISHED',
          ...(input.search ? { OR: [
            { title: { contains: input.search, mode: 'insensitive' } },
            { doi:   { contains: input.search, mode: 'insensitive' } },
          ] } : {}),
        },
        select: {
          id: true, title: true, doi: true,
          publication: { select: { title: true } },
          notices:     { select: { id: true, type: true, title: true, publishedAt: true }, orderBy: { publishedAt: 'desc' } },
        },
        orderBy: { updatedAt: 'desc' },
        take: 100,
      })
    }),

  createNotice: integrityProcedure
    .input(z.object({
      submissionId: z.string().uuid(),
      type:         z.enum(['CORRECTION', 'EXPRESSION_OF_CONCERN', 'RETRACTION']),
      title:        z.string().trim().min(3).max(300),
      body:         z.string().trim().min(10).max(20000),
    }))
    .mutation(async ({ ctx, input }) => {
      const sub = await ctx.prisma.submission.findFirst({
        where:  { id: input.submissionId, tenantId: ctx.user.tenantId },
        select: { id: true, status: true, notices: { where: { type: 'RETRACTION' }, select: { id: true } } },
      })
      if (!sub) throw new TRPCError({ code: 'NOT_FOUND' })
      if (sub.status !== 'PUBLISHED')
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Notices are for published articles' })
      if (input.type === 'RETRACTION' && sub.notices.length)
        throw new TRPCError({ code: 'CONFLICT', message: 'This article is already retracted' })
      const notice = await ctx.prisma.articleNotice.create({
        data: { ...input, createdById: ctx.user.id },
      })
      await ctx.prisma.workflowLog.create({
        data: {
          submissionId: sub.id, fromStatus: sub.status, toStatus: sub.status, performedBy: ctx.user.id,
          note: `${input.type.replace(/_/g, ' ').toLowerCase()} notice published: ${input.title}`,
          metadata: { noticeId: notice.id, noticeType: input.type },
        },
      })
      // The notice is out; neither of these failing may undo that.
      await announceNotice(ctx.prisma, ctx.queues[QUEUES.NOTIFICATION], notice.id)
        .catch(err => console.error('[notice] Could not email about it:', err))
      depositNotice(ctx.prisma, notice.id).catch(err => console.error('[notice] Crossref:', err))
      return notice
    }),
})
