// Questions from the copy editor to the author. The bot suggests some; the
// copy editor edits, adds, sends or dismisses them; the author (or a co-author
// with edit access) answers; the copy editor marks them resolved.
import { z } from 'zod'
import { TRPCError } from '@trpc/server'
import { QUEUES, isEditorialStaff, isProductionManager, type AuthUser } from '@pubflow/types'
import { router, protectedProcedure } from '../trpc/procedures.js'
import { coAuthorAccess } from '../lib/submission-access.js'
import type { PrismaClient } from '@pubflow/db'

type Side = 'desk' | 'author' | 'reader'

/** Which side of the conversation this person is on. An author who also has
 *  a staff role is on the author's side for their own paper. */
async function sideOf(prisma: PrismaClient, user: AuthUser, submissionId: string) {
  const sub = await prisma.submission.findFirst({
    where: { id: submissionId, tenantId: user.tenantId },
    select: { id: true, title: true, authorId: true, status: true, author: { select: { email: true } } },
  })
  if (!sub) throw new TRPCError({ code: 'NOT_FOUND' })
  let side: Side | null = null
  if (sub.authorId === user.id) side = 'author'
  else if (user.role === 'COPY_EDITOR') {
    const mine = await prisma.copyEdit.findFirst({ where: { submissionId, editorId: user.id }, select: { id: true } })
    if (mine) side = 'desk'
  } else if (isProductionManager(user.role) || isEditorialStaff(user.role)) side = 'desk'
  else {
    const level = await coAuthorAccess(prisma, user, submissionId)
    if (level) side = level === 'EDIT' ? 'author' : 'reader'
  }
  if (!side) throw new TRPCError({ code: 'FORBIDDEN' })
  return { sub, side }
}

async function forDesk(prisma: PrismaClient, user: AuthUser, queryId: string) {
  const q = await prisma.authorQuery.findUnique({ where: { id: queryId } })
  if (!q) throw new TRPCError({ code: 'NOT_FOUND' })
  const { side, sub } = await sideOf(prisma, user, q.submissionId)
  if (side !== 'desk') throw new TRPCError({ code: 'FORBIDDEN' })
  return { q, sub }
}

const text = z.string().trim().min(5, 'Please write the question out').max(2000)
const gone = () => new TRPCError({ code: 'CONFLICT', message: 'This query has just changed. Reload and try again.' })

export const authorQueryRouter = router({
  list: protectedProcedure
    .input(z.object({ submissionId: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      const { side } = await sideOf(ctx.prisma, ctx.user, input.submissionId)
      const queries = await ctx.prisma.authorQuery.findMany({
        where: {
          submissionId: input.submissionId,
          // The author sees what was sent to them, nothing else.
          status: { in: side === 'desk' ? ['SUGGESTED', 'OPEN', 'ANSWERED', 'RESOLVED'] : ['OPEN', 'ANSWERED', 'RESOLVED'] },
        },
        select: {
          id: true, number: true, question: true, context: true, status: true,
          answer: true, sentAt: true, answeredAt: true, ...(side === 'desk' ? { askedById: true } : {}),
        },
        orderBy: [{ number: 'asc' }, { createdAt: 'asc' }],
      })
      return { side, queries }
    }),

  // Add a question of one's own. It waits with the suggestions until sent.
  add: protectedProcedure
    .input(z.object({ submissionId: z.string().uuid(), question: text, context: z.string().trim().max(1000).optional() }))
    .mutation(async ({ ctx, input }) => {
      const { side } = await sideOf(ctx.prisma, ctx.user, input.submissionId)
      if (side !== 'desk') throw new TRPCError({ code: 'FORBIDDEN' })
      return ctx.prisma.authorQuery.create({
        data: { submissionId: input.submissionId, question: input.question, context: input.context || null, askedById: ctx.user.id },
      })
    }),

  edit: protectedProcedure
    .input(z.object({ id: z.string().uuid(), question: text }))
    .mutation(async ({ ctx, input }) => {
      await forDesk(ctx.prisma, ctx.user, input.id)
      const { count } = await ctx.prisma.authorQuery.updateMany({
        where: { id: input.id, status: 'SUGGESTED' }, data: { question: input.question, askedById: ctx.user.id },
      })
      if (!count) throw gone()
      return { success: true }
    }),

  dismiss: protectedProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      await forDesk(ctx.prisma, ctx.user, input.id)
      // Kept, so the bot doesn't suggest it again.
      const { count } = await ctx.prisma.authorQuery.updateMany({
        where: { id: input.id, status: 'SUGGESTED' }, data: { status: 'DISMISSED' },
      })
      if (!count) throw gone()
      return { success: true }
    }),

  send: protectedProcedure
    .input(z.object({ submissionId: z.string().uuid(), ids: z.array(z.string().uuid()).min(1).max(100) }))
    .mutation(async ({ ctx, input }) => {
      const { prisma, queues, user } = ctx
      const { side, sub } = await sideOf(prisma, user, input.submissionId)
      if (side !== 'desk') throw new TRPCError({ code: 'FORBIDDEN' })
      const sent = await prisma.$transaction(async tx => {
        // Numbered when sent, so the author sees 1, 2, 3 without gaps.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${input.submissionId}))`
        const rows = await tx.authorQuery.findMany({
          where: { id: { in: input.ids }, submissionId: input.submissionId, status: 'SUGGESTED' },
          orderBy: { createdAt: 'asc' }, select: { id: true },
        })
        const { _max } = await tx.authorQuery.aggregate({ where: { submissionId: input.submissionId }, _max: { number: true } })
        let number = _max.number ?? 0
        for (const r of rows) {
          await tx.authorQuery.update({
            where: { id: r.id },
            data: { status: 'OPEN', number: ++number, sentAt: new Date(), sentById: user.id },
          })
        }
        return rows.length
      })
      if (!sent) throw gone()
      await queues[QUEUES.NOTIFICATION].add('author-queries', {
        type: 'NOTIFICATION', to: [sub.author.email], template: 'AUTHOR_QUERIES',
        data: { submissionId: sub.id, title: sub.title, count: sent },
      })
      return { sent }
    }),

  answer: protectedProcedure
    .input(z.object({ id: z.string().uuid(), answer: z.string().trim().min(1, 'Please write an answer').max(5000) }))
    .mutation(async ({ ctx, input }) => {
      const { prisma, queues, user } = ctx
      const q = await prisma.authorQuery.findUnique({ where: { id: input.id } })
      if (!q) throw new TRPCError({ code: 'NOT_FOUND' })
      const { side, sub } = await sideOf(prisma, user, q.submissionId)
      if (side !== 'author') throw new TRPCError({ code: 'FORBIDDEN' })
      const { count } = await prisma.authorQuery.updateMany({
        where: { id: q.id, status: { in: ['OPEN', 'ANSWERED'] } },
        data: { status: 'ANSWERED', answer: input.answer, answeredById: user.id, answeredAt: new Date() },
      })
      if (!count) throw new TRPCError({ code: 'BAD_REQUEST', message: 'This query is closed' })

      // One email to the desk when the last question is answered.
      const open = await prisma.authorQuery.count({ where: { submissionId: q.submissionId, status: 'OPEN' } })
      if (!open && q.status === 'OPEN') {
        const asked = await prisma.authorQuery.findMany({
          where: { submissionId: q.submissionId, sentBy: { status: 'ACTIVE' } },
          select: { sentBy: { select: { email: true } } }, distinct: ['sentById'],
        })
        const to = asked.flatMap(a => a.sentBy?.email ?? [])
        if (to.length) await queues[QUEUES.NOTIFICATION].add('author-queries-answered', {
          type: 'NOTIFICATION', to, template: 'AUTHOR_QUERIES_ANSWERED', data: { submissionId: sub.id, title: sub.title },
        })
      }
      return { open }
    }),

  resolve: protectedProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      await forDesk(ctx.prisma, ctx.user, input.id)
      const { count } = await ctx.prisma.authorQuery.updateMany({
        where: { id: input.id, status: { in: ['OPEN', 'ANSWERED'] } }, data: { status: 'RESOLVED' },
      })
      if (!count) throw gone()
      return { success: true }
    }),

  suggest: protectedProcedure
    .input(z.object({ copyEditId: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      const ce = await ctx.prisma.copyEdit.findUnique({ where: { id: input.copyEditId }, select: { id: true, submissionId: true } })
      if (!ce) throw new TRPCError({ code: 'NOT_FOUND' })
      const { side } = await sideOf(ctx.prisma, ctx.user, ce.submissionId)
      if (side !== 'desk') throw new TRPCError({ code: 'FORBIDDEN' })
      await ctx.queues[QUEUES.COPYEDIT].add('author-queries', { type: 'AUTHOR_QUERIES', submissionId: ce.submissionId, copyEditId: ce.id })
      return { queued: true }
    }),
})
