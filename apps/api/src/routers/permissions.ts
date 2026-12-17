// What the caller may do with each file of a work now (W19): the
// permission matrix (packages/types/src/permissions.ts) applied to their
// role, the work's stage and whether it is their own. For the workspace
// shell (W1) and anything that shows files with what can be done to them.
import { z } from 'zod'
import { TRPCError } from '@trpc/server'
import {
  FILE_KINDS, ROLE_RULES, fileAccess, flowOf, isBookRole, rowsFor, type Access, type FileKind,
} from '@pubflow/types'

// Files about the work rather than its text: seeing the work is enough.
const WORK_FILES: readonly FileKind[] = ['cover', 'metadata']
import { router, protectedProcedure } from '../trpc/procedures.js'
import { canAccessManuscript, canCoAuthorEdit, coAuthorAccess } from '../lib/submission-access.js'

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
      // Opening the work's files, and seeing the work at all: a cover
      // designer or royalties manager (X5) sees their book but not its
      // manuscript; a co-author with view access sees the paper.
      const opensFiles = (await canAccessManuscript(prisma, user, sub)) || Boolean(await coAuthorAccess(prisma, user, sub.id))
      const seesWork = opensFiles || (isBookRole(user.role) && !ROLE_RULES[user.role].manuscripts)
      const own = sub.authorId === user.id || (await canCoAuthorEdit(prisma, user, sub)) || user.role === 'CHAPTER_AUTHOR'
      const ask = { role: user.role, status: sub.status, workflowKey: sub.workflowKey, own }
      const files = Object.fromEntries(FILE_KINDS.map(file => [file,
        fileAccess({ ...ask, file, canSee: WORK_FILES.includes(file) ? seesWork : opensFiles })])) as Record<FileKind, Access>
      // Reviewers comment in the review workspace (W16), not in the file.
      if (user.role === 'PEER_REVIEWER' && files.manuscript !== 'none') files.manuscript = 'read'
      return { flow: flowOf(sub.workflowKey), rows: rowsFor(sub.status, sub.workflowKey), files }
    }),
})
