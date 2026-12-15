// Co-authors confirm (or decline) the authorship the submitting author
// claimed for them. A co-author is matched by the email address listed in
// Submission.coAuthors; they can read the paper's details and download the
// manuscript. The corresponding author can give each of them more:
// VIEW (the whole submission page) or EDIT (also the manuscript, files and
// proof) — see coAuthorAccess in lib/submission-access.ts.
import { z } from 'zod'
import { TRPCError } from '@trpc/server'
import { isEditorialStaff } from '@pubflow/types'
import { QUEUES } from '@pubflow/types'
import { router, protectedProcedure } from '../trpc/procedures.js'
import { coAuthoredSubmissionIds } from '../lib/access-scope.js'

type CoAuthor = { name?: string; email?: string; affiliation?: string; orcid?: string }
const listed = (json: unknown): CoAuthor[] => (Array.isArray(json) ? (json as CoAuthor[]) : [])
const norm = (e: string) => e.trim().toLowerCase()

async function assertCoAuthor(prisma: any, user: { tenantId: string; email: string }, submissionId: string) {
  const ids = await coAuthoredSubmissionIds(prisma, user.tenantId, user.email)
  if (!ids.includes(submissionId)) throw new TRPCError({ code: 'FORBIDDEN', message: 'You are not listed as a co-author' })
}

export const coauthorRouter = router({
  // Papers that list the caller as a co-author (never drafts: the author may
  // still be editing the list).
  mine: protectedProcedure.query(async ({ ctx }) => {
    const ids = await coAuthoredSubmissionIds(ctx.prisma, ctx.user.tenantId, ctx.user.email)
    if (!ids.length) return []
    const mayOpen = ['AUTHOR', 'CO_AUTHOR', 'CHAPTER_AUTHOR'].includes(ctx.user.role)
    const rows = await ctx.prisma.submission.findMany({
      where: {
        id: { in: ids }, tenantId: ctx.user.tenantId,
        // …except drafts whose author gave the caller access.
        OR: [
          { status: { not: 'DRAFT' } },
          ...(mayOpen ? [{ coAuthorAccess: { some: { email: norm(ctx.user.email) } } }] : []),
        ],
      },
      select: {
        id: true, title: true, status: true, submittedAt: true,
        publication: { select: { title: true } },
        author:      { select: { firstName: true, lastName: true } },
        authorshipConfirmations: {
          where: { email: norm(ctx.user.email) }, select: { response: true, respondedAt: true, note: true },
        },
        coAuthorAccess: { where: { email: norm(ctx.user.email) }, select: { level: true } },
      },
      orderBy: { submittedAt: 'desc' },
    })
    return rows.map(({ authorshipConfirmations, coAuthorAccess, ...r }) => ({
      ...r,
      myResponse: authorshipConfirmations[0] ?? null,
      myAccess:   mayOpen ? coAuthorAccess[0]?.level ?? null : null,
    }))
  }),

  byId: protectedProcedure
    .input(z.object({ submissionId: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      await assertCoAuthor(ctx.prisma, ctx.user, input.submissionId)
      const s = await ctx.prisma.submission.findFirst({
        where:  { id: input.submissionId, tenantId: ctx.user.tenantId, status: { not: 'DRAFT' } },
        select: {
          id: true, title: true, abstract: true, keywords: true, status: true, submittedAt: true, coAuthors: true,
          publication: { select: { title: true } },
          author:      { select: { firstName: true, lastName: true, email: true, affiliation: true } },
          manuscripts: {
            where: { isLatest: true }, select: { id: true, version: true, format: true, uploadedAt: true }, take: 1,
          },
          authorshipConfirmations: {
            where: { email: norm(ctx.user.email) }, select: { response: true, respondedAt: true, note: true },
          },
        },
      })
      if (!s) throw new TRPCError({ code: 'NOT_FOUND' })
      const { authorshipConfirmations, coAuthors, ...rest } = s
      return {
        ...rest,
        // Names and affiliations only: co-authors don't get each other's emails.
        coAuthors: listed(coAuthors).map(c => ({ name: c.name ?? '', affiliation: c.affiliation ?? null })),
        myResponse: authorshipConfirmations[0] ?? null,
      }
    }),

  respond: protectedProcedure
    .input(z.object({
      submissionId: z.string().uuid(),
      decision:     z.enum(['CONFIRMED', 'DECLINED']),
      note:         z.string().trim().max(2000).optional(),
    }))
    .mutation(async ({ ctx, input }) => {
      await assertCoAuthor(ctx.prisma, ctx.user, input.submissionId)
      const sub = await ctx.prisma.submission.findFirst({
        where: { id: input.submissionId, tenantId: ctx.user.tenantId }, select: { status: true },
      })
      if (!sub || sub.status === 'DRAFT') throw new TRPCError({ code: 'NOT_FOUND' })
      if (input.decision === 'DECLINED' && !input.note)
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Please tell the editors why you are declining' })
      const email = norm(ctx.user.email)
      const data = { response: input.decision, note: input.note ?? null, userId: ctx.user.id, respondedAt: new Date() }
      const saved = await ctx.prisma.authorshipConfirmation.upsert({
        where:  { submissionId_email: { submissionId: input.submissionId, email } },
        create: { submissionId: input.submissionId, email, ...data },
        update: data,
        select: { response: true, respondedAt: true, note: true },
      })
      // Not an author after all: whatever access they were given goes too.
      if (input.decision === 'DECLINED')
        await ctx.prisma.coAuthorAccess.deleteMany({ where: { submissionId: input.submissionId, email } })
      // Recorded in the workflow history so editors see it in the timeline.
      await ctx.prisma.workflowLog.create({
        data: {
          submissionId: input.submissionId, fromStatus: sub.status, toStatus: sub.status, performedBy: ctx.user.id,
          note: `Co-author ${email} ${input.decision === 'CONFIRMED' ? 'confirmed' : 'declined'} authorship`,
          metadata: { authorship: input.decision },
        },
      })
      return saved
    }),

  // Per co-author response, for the submitting author and the editors.
  statusFor: protectedProcedure
    .input(z.object({ submissionId: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      const s = await ctx.prisma.submission.findFirst({
        where:  { id: input.submissionId, tenantId: ctx.user.tenantId },
        select: { authorId: true, coAuthors: true, authorshipConfirmations: true, coAuthorAccess: true },
      })
      if (!s) throw new TRPCError({ code: 'NOT_FOUND' })
      const allowed = s.authorId === ctx.user.id || isEditorialStaff(ctx.user.role)
        || ctx.user.role === 'RESEARCH_INTEGRITY_OFFICER'
      if (!allowed) throw new TRPCError({ code: 'FORBIDDEN' })
      const byEmail = new Map(s.authorshipConfirmations.map(c => [c.email, c]))
      const levels = new Map(s.coAuthorAccess.map(a => [a.email, a.level]))
      const people = listed(s.coAuthors).filter(c => c.email)
      const accounts = people.length ? await ctx.prisma.user.findMany({
        where: {
          tenantId: ctx.user.tenantId, status: 'ACTIVE',
          OR: people.map(c => ({ email: { equals: c.email!.trim(), mode: 'insensitive' as const } })),
        },
        select: { email: true },
      }) : []
      const withAccount = new Set(accounts.map(a => norm(a.email)))
      return people.map(c => {
        const r = byEmail.get(norm(c.email!))
        return {
          name: c.name ?? '', email: c.email!,
          response: r?.response ?? null, respondedAt: r?.respondedAt ?? null, note: r?.note ?? null,
          access: levels.get(norm(c.email!)) ?? null,
          hasAccount: withAccount.has(norm(c.email!)),
        }
      })
    }),

  // The corresponding author decides what each listed co-author may do.
  setAccess: protectedProcedure
    .input(z.object({
      submissionId: z.string().uuid(),
      email:        z.string().email(),
      level:        z.enum(['NONE', 'VIEW', 'EDIT']),
    }))
    .mutation(async ({ ctx, input }) => {
      const s = await ctx.prisma.submission.findFirst({
        where:  { id: input.submissionId, tenantId: ctx.user.tenantId },
        select: { authorId: true, title: true, status: true, coAuthors: true },
      })
      if (!s) throw new TRPCError({ code: 'NOT_FOUND' })
      if (s.authorId !== ctx.user.id)
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Only the corresponding author can give co-authors access' })
      const email = norm(input.email)
      const key = { submissionId_email: { submissionId: input.submissionId, email } }
      const before = await ctx.prisma.coAuthorAccess.findUnique({ where: key })

      if (input.level === 'NONE') {
        await ctx.prisma.coAuthorAccess.deleteMany({ where: { submissionId: input.submissionId, email } })
      } else {
        if (!listed(s.coAuthors).some(c => c.email && norm(c.email) === email))
          throw new TRPCError({ code: 'BAD_REQUEST', message: 'That person is not listed as a co-author of this paper' })
        const answer = await ctx.prisma.authorshipConfirmation.findUnique({ where: key, select: { response: true } })
        if (answer?.response === 'DECLINED')
          throw new TRPCError({ code: 'BAD_REQUEST', message: 'They said they are not an author of this paper, so they can\'t be given access' })
        await ctx.prisma.coAuthorAccess.upsert({
          where: key, create: { submissionId: input.submissionId, email, level: input.level }, update: { level: input.level },
        })
      }

      const changed = (before?.level ?? 'NONE') !== input.level
      if (changed) {
        await ctx.prisma.workflowLog.create({
          data: {
            submissionId: input.submissionId, fromStatus: s.status, toStatus: s.status, performedBy: ctx.user.id,
            note: input.level === 'NONE' ? `Removed co-author ${email}'s access`
              : `Gave co-author ${email} ${input.level === 'EDIT' ? 'edit' : 'view'} access`,
          },
        })
      }
      // Tell them when they can do more than before.
      if (changed && input.level !== 'NONE' && before?.level !== 'EDIT') {
        await ctx.queues[QUEUES.NOTIFICATION].add('coauthor-access', {
          type: 'NOTIFICATION', to: [email], template: 'COAUTHOR_ACCESS',
          data: {
            submissionId: input.submissionId, title: s.title, level: input.level,
            authorName: [ctx.user.firstName, ctx.user.lastName].filter(Boolean).join(' ') || ctx.user.email,
          },
        })
      }
      return { email, access: input.level === 'NONE' ? null : input.level }
    }),
})
