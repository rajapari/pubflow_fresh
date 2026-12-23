import { z } from 'zod'
import { TRPCError } from '@trpc/server'
import { coAuthorAccess, assertNotOwnPaper, isOwnPaper, reviewsForAuthor } from '../lib/submission-access.js'
import { coAuthoredSubmissionIds } from '../lib/access-scope.js'
import type { AnyRouter } from '@trpc/server'
import { router, protectedProcedure, editorialProcedure } from '../trpc/procedures.js'
import { checkConflicts } from '../lib/reviewer-coi.js'
import { AssignReviewerSchema, SubmitReviewSchema, AcceptReviewSchema, DeclineReviewSchema } from '@pubflow/types'
import { QUEUES, isEditorialStaff, reviewStages, workflowFor } from '@pubflow/types'

export const reviewRouter = router({

  list: protectedProcedure
    .input(z.object({
      status: z.enum(['INVITED', 'ACCEPTED', 'DECLINED', 'IN_PROGRESS', 'SUBMITTED', 'OVERDUE', 'CANCELLED']).optional(),
      page: z.number().min(1).default(1),
      limit: z.number().min(1).max(100).default(20),
    }))
    .query(async ({ ctx, input }) => {
      const { user, prisma } = ctx

      // Only PEER_REVIEWERs can see their assigned reviews
      if (user.role !== 'PEER_REVIEWER' && !isEditorialStaff(user.role)) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Only reviewers can list reviews' })
      }

      // Editors don't see who is reviewing their own papers.
      const submission = {
        tenantId: user.tenantId,
        ...(user.role === 'PEER_REVIEWER' ? {} : {
          authorId: { not: user.id },
          id: { notIn: await coAuthoredSubmissionIds(prisma, user.tenantId, user.email) },
        }),
      }

      const [reviews, total] = await Promise.all([
        prisma.review.findMany({
          where: {
            AND: [
              user.role === 'PEER_REVIEWER' ? { reviewerId: user.id } : {},
              input.status ? { status: input.status } : {},
            ],
            submission,
          },
          include: {
            submission: {
              select: {
                id: true,
                title: true,
                status: true,
                createdAt: true,
                author: { select: { id: true, firstName: true, lastName: true, email: true } },
                publication: { select: { doubleBlindReview: true } },
              },
            },
            reviewer: { select: { id: true, firstName: true, lastName: true, email: true } },
          },
          orderBy: { createdAt: 'desc' },
          skip: (input.page - 1) * input.limit,
          take: input.limit,
        }),
        prisma.review.count({
          where: {
            AND: [
              user.role === 'PEER_REVIEWER' ? { reviewerId: user.id } : {},
              input.status ? { status: input.status } : {},
            ],
            submission,
          },
        }),
      ])

      // Double-blind review: a reviewer never sees the author's identity for
      // a publication that has it on — enforced here (the data itself),
      // not just hidden by the UI. Editors still see it; they're not blind.
      const visibleReviews = reviews.map((r) =>
        user.role === 'PEER_REVIEWER' && r.submission.publication.doubleBlindReview
          ? { ...r, submission: { ...r.submission, author: null } }
          : r
      )

      return { reviews: visibleReviews, total, page: input.page, limit: input.limit }
    }),

  byId: protectedProcedure
    .input(z.object({ id: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      const { user, prisma } = ctx
      const review = await prisma.review.findUnique({
        where: { id: input.id },
        include: {
          submission: {
            select: {
              id: true,
              title: true,
              status: true,
              abstract: true,
              createdAt: true,
              responseToReviewers: true,
              author: { select: { id: true, firstName: true, lastName: true, email: true } },
              publication: { select: { doubleBlindReview: true } },
            },
          },
          reviewer: { select: { id: true, firstName: true, lastName: true, email: true } },
        },
      })
      if (!review) throw new TRPCError({ code: 'NOT_FOUND' })

      // Tenant isolation + role check
      const submission = await prisma.submission.findUnique({
        where: { id: review.submissionId },
      })
      if (!submission || submission.tenantId !== user.tenantId) throw new TRPCError({ code: 'FORBIDDEN' })

      // Only reviewer or editors can see a review
      if (user.id !== review.reviewerId && !isEditorialStaff(user.role) && user.role !== 'RESEARCH_INTEGRITY_OFFICER') {
        throw new TRPCError({ code: 'FORBIDDEN' })
      }
      if (user.id !== review.reviewerId) await assertNotOwnPaper(prisma, user, submission)

      // Double-blind review: see the note in review.list — same rule, data
      // itself redacted, not just hidden by the UI.
      if (user.role === 'PEER_REVIEWER' && review.submission.publication.doubleBlindReview) {
        return { ...review, submission: { ...review.submission, author: null } }
      }
      return review
    }),

  assignReviewer: editorialProcedure
    .input(AssignReviewerSchema)
    .mutation(async ({ ctx, input }) => {
      const { user, prisma, queues } = ctx
      const sub = await prisma.submission.findFirst({
        where: { id: input.submissionId, tenantId: user.tenantId },
        include: { author: true },
      })
      if (!sub) throw new TRPCError({ code: 'NOT_FOUND', message: 'Submission not found' })
      await assertNotOwnPaper(prisma, user, sub)
      if (!reviewStages(workflowFor(sub.workflowKey)).includes(sub.status)) {
        throw new TRPCError({ code: 'BAD_REQUEST', message: `Cannot invite a reviewer while the submission is ${sub.status}` })
      }

      const reviewer = await prisma.user.findFirst({
        where: { id: input.reviewerId, tenantId: user.tenantId, role: 'PEER_REVIEWER' },
        include: { assignedReviews: { select: { status: true, submission: { select: { id: true } } } } },
      })
      if (!reviewer) throw new TRPCError({ code: 'NOT_FOUND', message: 'Reviewer not found' })

      const coi = checkConflicts(sub, reviewer)
      const who = [reviewer.firstName, reviewer.lastName].filter(Boolean).join(' ') || reviewer.email
      if (coi.hard)
        throw new TRPCError({ code: 'BAD_REQUEST', message: `${who} can't review this submission: ${coi.hard}.` })
      if (coi.affiliation && !input.acknowledgeConflict)
        throw new TRPCError({ code: 'PRECONDITION_FAILED', message: `Possible conflict of interest: ${who} has the ${coi.affiliation}.` })

      const DEFAULT_REVIEW_DAYS = 21
      // A date field sends midnight UTC; a day of slack lets "today" through
      // in every time zone.
      if (input.dueAt && input.dueAt.getTime() < new Date(new Date().toISOString().slice(0, 10)).getTime() - 86_400_000) {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'The due date is in the past. Choose today or a later date.' })
      }
      const dueAt = input.dueAt ?? new Date(Date.now() + DEFAULT_REVIEW_DAYS * 86_400_000)

      const review = await prisma.review.create({
        data: {
          submissionId: input.submissionId,
          reviewerId: input.reviewerId,
          status: 'INVITED',
          dueAt,
        },
        include: { submission: true, reviewer: true },
      })

      // Queue notification
      await queues[QUEUES.NOTIFICATION].add('review-invited', {
        type: 'NOTIFICATION',
        to: [reviewer.email],
        template: 'REVIEW_INVITED',
        data: { title: sub.title, reviewId: review.id, submissionId: sub.id },
      })

      return review
    }),

  // Chase a reviewer now (the scheduler also reminds automatically before
  // the due date). At most once a day per review.
  remind: editorialProcedure
    .input(z.object({ reviewId: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      const { user, prisma, queues } = ctx
      const review = await prisma.review.findFirst({
        where: { id: input.reviewId, submission: { tenantId: user.tenantId } },
        include: { reviewer: { select: { email: true } }, submission: { select: { id: true, title: true, authorId: true } } },
      })
      if (!review) throw new TRPCError({ code: 'NOT_FOUND', message: 'Review not found' })
      await assertNotOwnPaper(prisma, user, review.submission)
      if (!['INVITED', 'ACCEPTED', 'IN_PROGRESS', 'OVERDUE'].includes(review.status))
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'This review is not outstanding' })
      if (review.lastReminderSentAt && Date.now() - review.lastReminderSentAt.getTime() < 86_400_000)
        throw new TRPCError({ code: 'TOO_MANY_REQUESTS', message: 'This reviewer was reminded in the last 24 hours' })
      const isOverdue = !!review.dueAt && review.dueAt < new Date()
      await queues[QUEUES.NOTIFICATION].add(`reminder-${review.id}-${Date.now()}`, {
        type: 'NOTIFICATION',
        to: [review.reviewer.email],
        template: 'REVIEW_REMINDER',
        data: {
          submissionId: review.submission.id, title: review.submission.title, isOverdue,
          dueDate: review.dueAt ? review.dueAt.toISOString() : '(no due date)',
        },
      })
      return prisma.review.update({
        where: { id: review.id },
        data: { lastReminderSentAt: new Date(), ...(isOverdue && review.status !== 'OVERDUE' ? { status: 'OVERDUE' } : {}) },
        select: { id: true, status: true, lastReminderSentAt: true },
      })
    }),

  acceptInvitation: protectedProcedure
    .input(AcceptReviewSchema)
    .mutation(async ({ ctx, input }) => {
      const { user, prisma } = ctx
      const review = await prisma.review.findUnique({ where: { id: input.reviewId } })
      if (!review) throw new TRPCError({ code: 'NOT_FOUND' })
      if (review.reviewerId !== user.id) throw new TRPCError({ code: 'FORBIDDEN' })
      if (review.status !== 'INVITED') throw new TRPCError({ code: 'BAD_REQUEST', message: 'Review not in INVITED status' })

      return prisma.review.update({
        where: { id: input.reviewId },
        data: { status: 'ACCEPTED' },
      })
    }),

  declineInvitation: protectedProcedure
    .input(DeclineReviewSchema)
    .mutation(async ({ ctx, input }) => {
      const { user, prisma, queues } = ctx
      const review = await prisma.review.findUnique({ where: { id: input.reviewId }, include: { submission: { select: { title: true } } } })
      if (!review) throw new TRPCError({ code: 'NOT_FOUND' })
      if (review.reviewerId !== user.id) throw new TRPCError({ code: 'FORBIDDEN' })
      if (review.status !== 'INVITED') throw new TRPCError({ code: 'BAD_REQUEST', message: 'Review not in INVITED status' })

      const reason = input.reason || null
      const updated = await prisma.review.update({
        where: { id: input.reviewId },
        data: { status: 'DECLINED', declineReason: reason, declinedAt: new Date() },
      })
      // The editors need to know, to invite someone else.
      const me = await prisma.user.findUnique({ where: { id: user.id }, select: { firstName: true, lastName: true, email: true } })
      await queues[QUEUES.NOTIFICATION].add('review-declined', {
        type: 'NOTIFICATION', to: [], template: 'REVIEW_DECLINED',
        data: {
          submissionId: review.submissionId, reviewId: review.id, title: review.submission.title,
          reviewerName: [me?.firstName, me?.lastName].filter(Boolean).join(' ') || me?.email || '', reason: reason ?? '',
        },
      })
      return updated
    }),

  submit: protectedProcedure
    .input(SubmitReviewSchema)
    .mutation(async ({ ctx, input }) => {
      const { user, prisma, queues } = ctx
      const review = await prisma.review.findUnique({
        where: { id: input.reviewId },
        include: { submission: { include: { author: true } } },
      })
      if (!review) throw new TRPCError({ code: 'NOT_FOUND' })
      if (review.reviewerId !== user.id) throw new TRPCError({ code: 'FORBIDDEN' })
      if (!['INVITED', 'ACCEPTED', 'IN_PROGRESS'].includes(review.status)) {
        throw new TRPCError({ code: 'BAD_REQUEST', message: `Review cannot be submitted from ${review.status} status` })
      }

      const updated = await prisma.review.update({
        where: { id: input.reviewId },
        data: {
          status: 'SUBMITTED',
          recommendation: input.recommendation,
          comments: input.comments,
          confidentialNotes: input.confidentialNotes,
          submittedAt: new Date(),
        },
      })

      // Notify editors that a review has been submitted (let worker resolve recipients)
      await queues[QUEUES.NOTIFICATION].add('review-submitted', {
        type: 'NOTIFICATION',
        to: [],
        template: 'REVIEW_SUBMITTED',
        data: { title: review.submission.title, reviewId: review.id, submissionId: review.submissionId },
      })

      // Advice for the editor only: the reviewer isn't told, and a queue
      // problem must not fail their submission.
      await queues[QUEUES.EDITORIAL].add('review-quality', {
        type: 'REVIEW_QUALITY', submissionId: review.submissionId, reviewId: review.id,
      }).catch((err: unknown) => console.error('[review] quality check not queued:', err))

      return updated
    }),

  startReview: protectedProcedure
    .input(z.object({ reviewId: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      const { user, prisma } = ctx
      const review = await prisma.review.findUnique({ where: { id: input.reviewId } })
      if (!review) throw new TRPCError({ code: 'NOT_FOUND' })
      if (review.reviewerId !== user.id) throw new TRPCError({ code: 'FORBIDDEN' })
      if (review.status !== 'ACCEPTED')
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Review must be ACCEPTED before starting' })

      return prisma.review.update({
        where: { id: input.reviewId },
        data: { status: 'IN_PROGRESS' },
      })
    }),

  listForSubmission: protectedProcedure
    .input(z.object({ submissionId: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      const { user, prisma } = ctx
      const submission = await prisma.submission.findUnique({
        where: { id: input.submissionId },
      })
      if (!submission) throw new TRPCError({ code: 'NOT_FOUND' })
      if (submission.tenantId !== user.tenantId) throw new TRPCError({ code: 'FORBIDDEN' })

      const own = await isOwnPaper(prisma, user, submission)
      const isAuthor = own || !!(await coAuthorAccess(prisma, user, submission.id))
      // Integrity officers read reviews when investigating review manipulation.
      const isEditor = !own && (isEditorialStaff(user.role) || user.role === 'RESEARCH_INTEGRITY_OFFICER')

      const reviews = await prisma.review.findMany({
        where: { submissionId: input.submissionId },
        include: {
          reviewer: { select: { id: true, firstName: true, lastName: true } },
        },
        orderBy: { createdAt: 'asc' },
      })

      if (isEditor) return reviews

      // Authors: only finished reviews, only once the decision is out, and
      // never who wrote them or the confidential notes to the editor. This
      // used to return every review with the reviewer's name to the author.
      if (isAuthor) return reviewsForAuthor(reviews, submission.status)

      // A reviewer sees their own review only. Anyone else in the tenant
      // (other authors, production staff) used to see every review here,
      // confidential notes included.
      if (user.role === 'PEER_REVIEWER') return reviews.filter(r => r.reviewerId === user.id)
      return []
    }),
})
