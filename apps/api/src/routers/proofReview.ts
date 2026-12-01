import { z } from 'zod'
import { TRPCError } from '@trpc/server'
import { router, protectedProcedure } from '../trpc/procedures.js'
import { QUEUES } from '@pubflow/types'

export const proofReviewRouter = router({
  // List all proof reviews for a submission
  listForSubmission: protectedProcedure
    .input(z.object({ submissionId: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      const submission = await ctx.prisma.submission.findFirst({
        where: { id: input.submissionId, tenantId: ctx.user.tenantId },
      })
      if (!submission) throw new TRPCError({ code: 'NOT_FOUND' })

      // Only editor, author, or an assigned proof reader can view proof
      // reviews — this list (not just proofReview.byId, which already had
      // the reviewer check) feeds the Proofing page's links, so missing it
      // here meant a proof reader got FORBIDDEN and "No proof reviews
      // assigned" on the very page meant to show her her own assignment.
      const isAuthor = submission.authorId === ctx.user.id
      const isEditor = ctx.user.role === 'EDITOR_IN_CHIEF' || ctx.user.role === 'SECTION_EDITOR'
      const isAssignedProofReader = ctx.user.role === 'PROOF_READER' && Boolean(
        await ctx.prisma.proofReview.findFirst({
          where: { submissionId: input.submissionId, reviewerId: ctx.user.id },
          select: { id: true },
        })
      )
      if (!isAuthor && !isEditor && !isAssignedProofReader) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Not authorized to view proof reviews for this submission' })
      }

      const reviews = await ctx.prisma.proofReview.findMany({
        where: { submissionId: input.submissionId },
        include: {
          reviewer: { select: { id: true, email: true, firstName: true, lastName: true } },
          output: { select: { id: true, format: true, status: true, generatedAt: true } },
        },
        orderBy: { createdAt: 'desc' },
      })

      return reviews.map(r => ({
        ...r,
        // Authors see minimal info during PROOF_REVIEW status
        comments: isAuthor ? null : r.comments,
      }))
    }),

  // Get a single proof review with full details
  byId: protectedProcedure
    .input(z.object({ id: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      const review = await ctx.prisma.proofReview.findFirst({
        where: { id: input.id, submission: { tenantId: ctx.user.tenantId } },
        include: {
          submission: true,
          reviewer: { select: { id: true, email: true, firstName: true, lastName: true } },
          output: true,
        },
      })
      if (!review) throw new TRPCError({ code: 'NOT_FOUND' })

      // Verify access
      const isAuthor = review.submission.authorId === ctx.user.id
      const isReviewer = review.reviewerId === ctx.user.id
      const isEditor = ctx.user.role === 'EDITOR_IN_CHIEF' || ctx.user.role === 'SECTION_EDITOR'

      if (!isAuthor && !isReviewer && !isEditor) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Not authorized to view this proof review' })
      }

      return {
        ...review,
        comments: isAuthor ? null : review.comments,
      }
    }),

  // Assign a proof reviewer
  assign: protectedProcedure
    .input(
      z.object({
        submissionId: z.string().uuid(),
        reviewerId: z.string().uuid(),
        round: z.number().min(1).default(1),
      })
    )
    .mutation(async ({ ctx, input }) => {
      if (ctx.user.role !== 'EDITOR_IN_CHIEF' && ctx.user.role !== 'SECTION_EDITOR') {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Only editors can assign proof reviewers' })
      }

      const submission = await ctx.prisma.submission.findFirst({
        where: { id: input.submissionId, tenantId: ctx.user.tenantId },
        include: { author: true },
      })
      if (!submission) throw new TRPCError({ code: 'NOT_FOUND' })

      if (submission.status !== 'TYPESETTING' && submission.status !== 'PROOF_REVIEW') {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Submission must be in TYPESETTING or PROOF_REVIEW status for proof review' })
      }

      const reviewer = await ctx.prisma.user.findFirst({
        where: { id: input.reviewerId, tenantId: ctx.user.tenantId },
      })
      if (!reviewer) throw new TRPCError({ code: 'NOT_FOUND', message: 'Reviewer not found' })

      if (!['SECTION_EDITOR', 'EDITOR_IN_CHIEF', 'PROOF_READER'].includes(reviewer.role)) {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'User must be SECTION_EDITOR, EDITOR_IN_CHIEF, or PROOF_READER' })
      }

      // There is nothing to proof without an actual typeset output —
      // previously nothing ever linked one (outputId stayed null forever),
      // so the proof reviewer could approve a proof with no PDF behind it
      // at all. Link the latest completed one here; submit() below also
      // refuses an APPROVED decision without it, in case this submission's
      // only completed output is later superseded by a failed re-run.
      const latestOutput = await ctx.prisma.output.findFirst({
        where: { submissionId: input.submissionId, status: 'COMPLETED' },
        orderBy: { generatedAt: 'desc' },
      })
      if (!latestOutput) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Cannot assign a proof reviewer — no typeset output has completed yet for this submission.',
        })
      }

      // Serializable isolation closes the check-then-create race: two
      // concurrent assign calls for the same reviewer/round can no longer
      // both pass the "no open review yet" check and create duplicates —
      // Postgres aborts the loser with a serialization failure instead.
      const review = await ctx.prisma.$transaction(async (tx) => {
        const existing = await tx.proofReview.findFirst({
          where: {
            submissionId: input.submissionId,
            reviewerId: input.reviewerId,
            round: input.round,
            status: { in: ['OPEN', 'IN_PROGRESS'] },
          },
        })
        if (existing) {
          throw new TRPCError({ code: 'CONFLICT', message: 'This reviewer already has an open proof review for this round' })
        }
        return tx.proofReview.create({
          data: {
            submissionId: input.submissionId,
            reviewerId: input.reviewerId,
            round: input.round,
            status: 'OPEN',
            outputId: latestOutput.id,
          },
          include: {
            reviewer: { select: { id: true, email: true, firstName: true, lastName: true } },
          },
        })
      }, { isolationLevel: 'Serializable' })

      await ctx.prisma.workflowLog.create({
        data: {
          submissionId: input.submissionId,
          toStatus: 'PROOF_REVIEW',
          performedBy: ctx.user.id,
          note: `Assigned proof reviewer: ${reviewer.email}`,
          metadata: { reviewerId: input.reviewerId, round: input.round },
        },
      })

      // Notify the author that their proof is ready for review
      await ctx.queues[QUEUES.NOTIFICATION].add('proof-ready', {
        type: 'NOTIFICATION',
        to: [submission.author.email],
        template: 'PROOF_READY',
        data: { submissionId: input.submissionId, title: submission.title },
      })

      return review
    }),

  // Submit a proof review
  submit: protectedProcedure
    .input(
      z.object({
        id: z.string().uuid(),
        comments: z.string().optional(),
        status: z.enum(['APPROVED', 'REJECTED', 'NEEDS_REVISION']),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const review = await ctx.prisma.proofReview.findUniqueOrThrow({
        where: { id: input.id },
      })

      // Only the assigned reviewer can submit
      if (review.reviewerId !== ctx.user.id) {
        throw new Error('Only the assigned reviewer can submit this proof review')
      }

      if (review.status === 'SUBMITTED') {
        throw new Error('This proof review has already been submitted')
      }

      // Defense in depth alongside assign()'s own check: an APPROVED
      // decision must have an actual typeset output behind it.
      if (input.status === 'APPROVED' && !review.outputId) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Cannot approve — no typeset output is linked to this proof review.',
        })
      }

      const updatedReview = await ctx.prisma.proofReview.update({
        where: { id: input.id },
        data: {
          status: 'SUBMITTED',
          comments: input.comments,
          submittedAt: new Date(),
        },
        include: {
          submission: true,
          reviewer: { select: { id: true, email: true, firstName: true, lastName: true } },
        },
      })

      // Log the submission
      await ctx.prisma.workflowLog.create({
        data: {
          submissionId: review.submissionId,
          toStatus: updatedReview.submission.status,
          performedBy: ctx.user.id,
          note: `Proof review submitted: ${input.status}`,
          metadata: {
            reviewId: input.id,
            decision: input.status,
            hasComments: !!input.comments,
          },
        },
      })

      // If all proof reviews are submitted, transition to next status
      const allReviews = await ctx.prisma.proofReview.findMany({
        where: { submissionId: review.submissionId, round: review.round },
      })

      const allSubmitted = allReviews.every(r => r.status === 'SUBMITTED' || r.id === input.id)
      if (allSubmitted) {
        const hasRejections = allReviews.some(
          r => r.id === input.id ? input.status === 'REJECTED' : r.status === 'REJECTED'
        )
        const nextStatus = hasRejections ? 'REVISION_REQUIRED' : 'APPROVED'

        const updatedSub = await ctx.prisma.submission.update({
          where: { id: review.submissionId },
          data: { status: nextStatus },
          include: { author: true },
        })

        if (nextStatus === 'REVISION_REQUIRED') {
          await ctx.queues[QUEUES.NOTIFICATION].add('proof-revision-requested', {
            type: 'NOTIFICATION',
            to: [updatedSub.author.email],
            template: 'REVISION_REQUESTED',
            data: { submissionId: review.submissionId, title: updatedSub.title },
          })
        }
      }

      return updatedReview
    }),

  // List all proof reviews across submissions (for editors)
  listAll: protectedProcedure
    .input(z.object({
      status: z.enum(['OPEN', 'IN_PROGRESS', 'APPROVED', 'REJECTED', 'NEEDS_REVISION', 'SUBMITTED']).optional(),
      page: z.number().min(1).default(1),
      limit: z.number().min(1).max(100).default(20),
    }))
    .query(async ({ ctx, input }) => {
      const isEditor = ['EDITOR_IN_CHIEF', 'SECTION_EDITOR', 'SUPER_ADMIN'].includes(ctx.user.role)
      const isProofReader = ctx.user.role === 'PROOF_READER'
      if (!isEditor && !isProofReader)
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Only editors and proof readers can list proof reviews' })

      const where: Record<string, unknown> = {
        submission: { tenantId: ctx.user.tenantId },
      }
      // A proof reader's "queue" is their own assignments, not the whole
      // tenant's — editors alone see every review across all reviewers.
      if (isProofReader) where['reviewerId'] = ctx.user.id
      if (input.status) where['status'] = input.status

      const [reviews, total] = await Promise.all([
        ctx.prisma.proofReview.findMany({
          where,
          include: {
            submission: { select: { id: true, title: true, status: true } },
            reviewer: { select: { id: true, firstName: true, lastName: true, email: true } },
            output: { select: { id: true, format: true, status: true } },
          },
          orderBy: { createdAt: 'desc' },
          skip: (input.page - 1) * input.limit,
          take: input.limit,
        }),
        ctx.prisma.proofReview.count({ where }),
      ])

      return { reviews, total, page: input.page, limit: input.limit }
    }),

  // Get a presigned download URL for a typeset output
  getDownloadUrl: protectedProcedure
    .input(z.object({ outputId: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      const { user, prisma, minio } = ctx
      const output = await prisma.output.findUniqueOrThrow({ where: { id: input.outputId } })
      const sub = await prisma.submission.findUnique({ where: { id: output.submissionId } })
      if (sub?.tenantId !== user.tenantId) throw new TRPCError({ code: 'FORBIDDEN' })
      if (!output.minioKey) throw new TRPCError({ code: 'NOT_FOUND', message: 'Output file not yet available' })

      const url = await minio.client.presignedGetObject(minio.bucket, output.minioKey, 3600)
      return { url, format: output.format }
    }),

  // ── Online proof workbench ─────────────────────────────
  // Authors and editors view the typeset PDF in the browser, answer numbered
  // queries (Q1, Q2, …) and mark structured corrections that the Correction
  // Applier bot later feeds back into typesetting.

  // Everything the workbench page needs in one call.
  workbench: protectedProcedure
    .input(z.object({ proofReviewId: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      const review = await ctx.prisma.proofReview.findUniqueOrThrow({
        where: { id: input.proofReviewId },
        include: {
          submission: { select: { id: true, title: true, status: true, authorId: true, tenantId: true } },
          reviewer:   { select: { id: true, email: true, firstName: true, lastName: true } },
          output:     true,
          queries:     { orderBy: { createdAt: 'asc' } },
          corrections: { orderBy: { createdAt: 'asc' } },
        },
      })

      const isAuthor   = review.submission.authorId === ctx.user.id
      const isReviewer = review.reviewerId === ctx.user.id
      const isEditor   = ['EDITOR_IN_CHIEF', 'SECTION_EDITOR', 'PROOF_READER', 'TYPESETTER'].includes(ctx.user.role)
      if (!isAuthor && !isReviewer && !isEditor)
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Not authorized for this proof' })
      if (review.submission.tenantId !== ctx.user.tenantId)
        throw new TRPCError({ code: 'FORBIDDEN' })

      let pdfUrl: string | null = null
      if (review.output?.minioKey) {
        pdfUrl = await ctx.minio.client.presignedGetObject(ctx.minio.bucket, review.output.minioKey, 3600)
      }

      return { review, pdfUrl, role: { isAuthor, isReviewer, isEditor } }
    }),

  // Raise a query on the proof (copyeditor/typesetter/editor).
  addQuery: protectedProcedure
    .input(z.object({
      proofReviewId: z.string().uuid(),
      question: z.string().min(3).max(2000),
      page: z.number().int().min(1).optional(),
      posX: z.number().min(0).max(1).optional(),
      posY: z.number().min(0).max(1).optional(),
    }))
    .mutation(async ({ ctx, input }) => {
      if (!['EDITOR_IN_CHIEF', 'SECTION_EDITOR', 'COPY_EDITOR', 'TYPESETTER', 'PROOF_READER'].includes(ctx.user.role))
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Only production staff can raise proof queries' })

      const review = await ctx.prisma.proofReview.findUniqueOrThrow({
        where: { id: input.proofReviewId },
        include: { submission: { select: { tenantId: true } }, queries: { select: { id: true } } },
      })
      if (review.submission.tenantId !== ctx.user.tenantId) throw new TRPCError({ code: 'FORBIDDEN' })

      return ctx.prisma.proofQuery.create({
        data: {
          proofReviewId: input.proofReviewId,
          submissionId:  review.submissionId,
          label:         `Q${review.queries.length + 1}`,
          raisedBy:      ctx.user.id,
          question:      input.question,
          page:          input.page,
          posX:          input.posX,
          posY:          input.posY,
        },
      })
    }),

  // Answer a query (author or editor).
  answerQuery: protectedProcedure
    .input(z.object({
      queryId: z.string().uuid(),
      answer:  z.string().min(1).max(4000),
    }))
    .mutation(async ({ ctx, input }) => {
      const query = await ctx.prisma.proofQuery.findUniqueOrThrow({
        where: { id: input.queryId },
        include: { proofReview: { include: { submission: { select: { authorId: true, tenantId: true } } } } },
      })
      const sub = query.proofReview.submission
      const isAuthor = sub.authorId === ctx.user.id
      const isEditor = ['EDITOR_IN_CHIEF', 'SECTION_EDITOR'].includes(ctx.user.role)
      if (!isAuthor && !isEditor) throw new TRPCError({ code: 'FORBIDDEN' })
      if (sub.tenantId !== ctx.user.tenantId) throw new TRPCError({ code: 'FORBIDDEN' })

      return ctx.prisma.proofQuery.update({
        where: { id: input.queryId },
        data: {
          status:       'ANSWERED',
          answer:       input.answer,
          answeredById: ctx.user.id,
          answeredAt:   new Date(),
        },
      })
    }),

  // Mark a query resolved once production has actioned the answer.
  resolveQuery: protectedProcedure
    .input(z.object({ queryId: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      if (!['EDITOR_IN_CHIEF', 'SECTION_EDITOR', 'COPY_EDITOR', 'TYPESETTER', 'PROOF_READER'].includes(ctx.user.role))
        throw new TRPCError({ code: 'FORBIDDEN' })
      const query = await ctx.prisma.proofQuery.findUniqueOrThrow({
        where: { id: input.queryId },
        include: { proofReview: { include: { submission: { select: { tenantId: true } } } } },
      })
      if (query.proofReview.submission.tenantId !== ctx.user.tenantId) throw new TRPCError({ code: 'FORBIDDEN' })

      return ctx.prisma.proofQuery.update({
        where: { id: input.queryId },
        data:  { status: 'RESOLVED' },
      })
    }),

  // Mark a correction on the proof (author, reviewer, or editor).
  addCorrection: protectedProcedure
    .input(z.object({
      proofReviewId: z.string().uuid(),
      kind: z.enum(['INSERT', 'DELETE', 'REPLACE', 'MOVE', 'QUERY_ANSWER', 'COMMENT']),
      page: z.number().int().min(1).optional(),
      posX: z.number().min(0).max(1).optional(),
      posY: z.number().min(0).max(1).optional(),
      targetText: z.string().max(2000).optional(),
      newText:    z.string().max(4000).optional(),
      note:       z.string().max(2000).optional(),
    }))
    .mutation(async ({ ctx, input }) => {
      const review = await ctx.prisma.proofReview.findUniqueOrThrow({
        where: { id: input.proofReviewId },
        include: { submission: { select: { authorId: true, tenantId: true, status: true } } },
      })
      const isAuthor   = review.submission.authorId === ctx.user.id
      const isReviewer = review.reviewerId === ctx.user.id
      const isEditor   = ['EDITOR_IN_CHIEF', 'SECTION_EDITOR', 'PROOF_READER'].includes(ctx.user.role)
      if (!isAuthor && !isReviewer && !isEditor) throw new TRPCError({ code: 'FORBIDDEN' })
      if (review.submission.tenantId !== ctx.user.tenantId) throw new TRPCError({ code: 'FORBIDDEN' })
      if (review.status === 'SUBMITTED')
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Proof already submitted — corrections are closed' })
      if ((input.kind === 'REPLACE' || input.kind === 'DELETE') && !input.targetText)
        throw new TRPCError({ code: 'BAD_REQUEST', message: `${input.kind} requires targetText` })
      if ((input.kind === 'REPLACE' || input.kind === 'INSERT') && !input.newText)
        throw new TRPCError({ code: 'BAD_REQUEST', message: `${input.kind} requires newText` })

      return ctx.prisma.proofCorrection.create({
        data: {
          proofReviewId: input.proofReviewId,
          submissionId:  review.submissionId,
          markedById:    ctx.user.id,
          kind:          input.kind,
          page:          input.page,
          posX:          input.posX,
          posY:          input.posY,
          targetText:    input.targetText,
          newText:       input.newText,
          note:          input.note,
        },
      })
    }),

  // Accept / reject / apply a correction (editors and typesetters).
  setCorrectionStatus: protectedProcedure
    .input(z.object({
      correctionId: z.string().uuid(),
      status: z.enum(['ACCEPTED', 'REJECTED', 'APPLIED']),
    }))
    .mutation(async ({ ctx, input }) => {
      if (!['EDITOR_IN_CHIEF', 'SECTION_EDITOR', 'TYPESETTER', 'PROOF_READER'].includes(ctx.user.role))
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Only production staff can action corrections' })
      const correction = await ctx.prisma.proofCorrection.findUniqueOrThrow({
        where: { id: input.correctionId },
        include: { proofReview: { include: { submission: { select: { tenantId: true } } } } },
      })
      if (correction.proofReview.submission.tenantId !== ctx.user.tenantId)
        throw new TRPCError({ code: 'FORBIDDEN' })

      return ctx.prisma.proofCorrection.update({
        where: { id: input.correctionId },
        data: {
          status:       input.status,
          resolvedById: ctx.user.id,
          resolvedAt:   new Date(),
        },
      })
    }),

  // Run the Correction Applier bot: applies every ACCEPTED correction to the
  // latest DOCX manuscript as a new version, marks them APPLIED, and flags
  // anything it cannot locate for manual application.
  applyCorrections: protectedProcedure
    .input(z.object({ submissionId: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      if (!['EDITOR_IN_CHIEF', 'SECTION_EDITOR', 'TYPESETTER'].includes(ctx.user.role))
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Only editors and typesetters can apply corrections' })

      const submission = await ctx.prisma.submission.findFirst({
        where: { id: input.submissionId, tenantId: ctx.user.tenantId },
      })
      if (!submission) throw new TRPCError({ code: 'NOT_FOUND' })
      if (!['PROOF_REVIEW', 'TYPESETTING'].includes(submission.status))
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: `Corrections are applied during proofing/typesetting — the submission is in ${submission.status}`,
        })

      const accepted = await ctx.prisma.proofCorrection.count({
        where: { submissionId: input.submissionId, status: 'ACCEPTED' },
      })
      if (accepted === 0)
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'No ACCEPTED corrections to apply — accept corrections first' })

      await ctx.queues[QUEUES.CORRECTION].add('apply-corrections', {
        type: 'CORRECTION_APPLY',
        submissionId: input.submissionId,
        requestedById: ctx.user.id,
      })
      return { queued: accepted }
    }),

  // Delete own correction while the proof is still open.
  deleteCorrection: protectedProcedure
    .input(z.object({ correctionId: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      const correction = await ctx.prisma.proofCorrection.findFirst({
        where: { id: input.correctionId, proofReview: { submission: { tenantId: ctx.user.tenantId } } },
        include: { proofReview: true },
      })
      if (!correction) throw new TRPCError({ code: 'NOT_FOUND' })
      const isOwner  = correction.markedById === ctx.user.id
      const isEditor = ['EDITOR_IN_CHIEF', 'SECTION_EDITOR'].includes(ctx.user.role)
      if (!isOwner && !isEditor) throw new TRPCError({ code: 'FORBIDDEN' })
      if (correction.status !== 'OPEN')
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Only OPEN corrections can be deleted' })

      await ctx.prisma.proofCorrection.delete({ where: { id: input.correctionId } })
      return { success: true }
    }),

  // Get list of outputs (to link with proof review)
  listOutputs: protectedProcedure
    .input(z.object({ submissionId: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      const submission = await ctx.prisma.submission.findFirst({
        where: { id: input.submissionId, tenantId: ctx.user.tenantId },
      })
      if (!submission) throw new TRPCError({ code: 'NOT_FOUND' })

      // Same access boundary as listForSubmission — an assigned proof
      // reader needs this to see what output she's actually proofing.
      const isAuthor = submission.authorId === ctx.user.id
      const isEditor = ctx.user.role === 'EDITOR_IN_CHIEF' || ctx.user.role === 'SECTION_EDITOR'
      const isAssignedProofReader = ctx.user.role === 'PROOF_READER' && Boolean(
        await ctx.prisma.proofReview.findFirst({
          where: { submissionId: input.submissionId, reviewerId: ctx.user.id },
          select: { id: true },
        })
      )
      if (!isAuthor && !isEditor && !isAssignedProofReader) {
        throw new TRPCError({ code: 'FORBIDDEN' })
      }

      return ctx.prisma.output.findMany({
        where: { submissionId: input.submissionId, status: 'COMPLETED' },
        orderBy: { generatedAt: 'desc' },
      })
    }),
})
