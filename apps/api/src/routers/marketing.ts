// Marketing: published articles with their promotion kits (lay summary,
// social-post drafts, SEO tags) and the journals' public descriptions. Only
// published, public material: no manuscripts, reviews or unpublished work.
import { z } from 'zod'
import { TRPCError } from '@trpc/server'
import { router, marketingProcedure } from '../trpc/procedures.js'

export const marketingRouter = router({
  published: marketingProcedure
    .input(z.object({ publicationId: z.string().uuid().optional() }))
    .query(async ({ ctx, input }) => {
      return ctx.prisma.submission.findMany({
        where: {
          tenantId: ctx.user.tenantId, status: 'PUBLISHED',
          ...(input.publicationId ? { publicationId: input.publicationId } : {}),
        },
        select: {
          id: true, title: true, abstract: true, keywords: true, doi: true, promoKit: true, updatedAt: true,
          publication: { select: { id: true, title: true } },
          author:      { select: { firstName: true, lastName: true } },
        },
        orderBy: { updatedAt: 'desc' },
        take: 300,
      })
    }),

  journals: marketingProcedure.query(async ({ ctx }) => {
    return ctx.prisma.publication.findMany({
      where:   { tenantId: ctx.user.tenantId, status: 'ACTIVE' },
      select:  { id: true, title: true, description: true, issn: true },
      orderBy: { title: 'asc' },
    })
  }),

  updateJournalDescription: marketingProcedure
    .input(z.object({ publicationId: z.string().uuid(), description: z.string().max(5000) }))
    .mutation(async ({ ctx, input }) => {
      const pub = await ctx.prisma.publication.findFirst({
        where: { id: input.publicationId, tenantId: ctx.user.tenantId }, select: { id: true },
      })
      if (!pub) throw new TRPCError({ code: 'NOT_FOUND' })
      return ctx.prisma.publication.update({
        where:  { id: pub.id },
        data:   { description: input.description || null },
        select: { id: true, description: true },
      })
    }),
})
