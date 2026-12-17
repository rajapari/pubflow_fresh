// What the caller may do with each file of a work now (W19): the
// permission matrix (packages/types/src/permissions.ts) applied to their
// role, the work's stage and whether it is their own (lib/work-access.ts).
// The workspace shell (W1) shows each file at this level.
import { z } from 'zod'
import { TRPCError } from '@trpc/server'
import { router, protectedProcedure } from '../trpc/procedures.js'
import { workAccess } from '../lib/work-access.js'

export const permissionsRouter = router({
  forSubmission: protectedProcedure
    .input(z.object({ submissionId: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      const { user, prisma } = ctx
      // The scoped client: what lies outside the caller's reach is not found.
      const sub = await prisma.submission.findFirst({
        where: { id: input.submissionId, tenantId: user.tenantId },
        select: { id: true, authorId: true, status: true, workflowKey: true },
      })
      if (!sub) throw new TRPCError({ code: 'NOT_FOUND' })
      const { flow, rows, files } = await workAccess(prisma, user, sub)
      return { flow, rows, files }
    }),
})
