import { z } from 'zod'
import { router, protectedProcedure } from '../trpc/procedures.js'
import { NullableOrcidSchema, UserRoleSchema } from '@pubflow/types'

export const userRouter = router({
  me: protectedProcedure.query(async ({ ctx }) => {
    return ctx.prisma.user.findUnique({
      where:  { id: ctx.user.id },
      select: { id:true, email:true, firstName:true, lastName:true,
                orcid:true, affiliation:true, role:true, tenantId:true, vendorId:true, createdAt:true },
    })
  }),

  updateProfile: protectedProcedure
    .input(z.object({
      firstName:   z.string().min(1).max(100).optional(),
      lastName:    z.string().max(100).optional(),
      orcid:       NullableOrcidSchema,
      affiliation: z.string().max(200).optional().nullable(),
    }))
    .mutation(async ({ ctx, input }) => {
      return ctx.prisma.user.update({
        where:  { id: ctx.user.id },
        data:   input,
        select: { id:true, email:true, firstName:true, lastName:true,
                  orcid:true, affiliation:true, role:true, createdAt:true },
      })
    }),

  list: protectedProcedure
    .input(z.object({ role: UserRoleSchema.optional() }))
    .query(async ({ ctx, input }) => {
      const where: Record<string, unknown> = { tenantId: ctx.user.tenantId, status: 'ACTIVE' }
      if (input.role) where['role'] = input.role
      // Staff pickers only. Authors, reviewers and non-editorial roles don't
      // get a directory of everyone's emails; vendor staff see their own
      // colleagues only.
      // Of the book roles (X5), only those that assign people get a picker.
      if (['AUTHOR', 'CO_AUTHOR', 'READER', 'PEER_REVIEWER', 'FINANCE_MANAGER', 'MARKETING_MANAGER', 'BOARD_MEMBER',
           'CHAPTER_AUTHOR', 'SERIES_EDITOR', 'INDEXER', 'COVER_DESIGNER', 'RIGHTS_PERMISSIONS_MANAGER', 'ROYALTIES_MANAGER'].includes(ctx.user.role))
        return []
      if (ctx.user.vendorId) where['vendorId'] = ctx.user.vendorId

      return ctx.prisma.user.findMany({
        where,
        select: { id:true, email:true, firstName:true, lastName:true, role:true, vendorId:true, vendor: { select: { name: true } } },
        orderBy: { firstName: 'asc' },
      })
    }),
})
