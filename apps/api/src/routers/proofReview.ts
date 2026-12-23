import { z } from 'zod'
import { TRPCError } from '@trpc/server'
import { assertAssignable } from '../lib/access-scope.js'
import { coAuthorAccess } from '../lib/submission-access.js'
import { router, protectedProcedure } from '../trpc/procedures.js'
import { QUEUES, isProductionManager, masterKindFor, mastersOpenAt, workflowFor } from '@pubflow/types'
import { hasMaster, queueMasterBuild } from '../lib/content-master.js'
import { PDF_OUTPUT_FORMATS, PROOF_DECIDED_STATUSES, assertReadyForProof, correctionsConflict, moveOpenRoundsToNewestPdf, pdfOutdatedBy, proofRounds, unappliedCorrections } from '../lib/proof-gates.js'
import { dispatchStageBots } from '../lib/bot-dispatch.js'

/** Add a line to a correction's note without losing what was there. */
const withNote = (note: string | null, line: string) => (note ? `${note} — ${line}` : line)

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
      const isAuthor = submission.authorId === ctx.user.id || !!(await coAuthorAccess(ctx.prisma, ctx.user, submission.id))
      const isEditor = isProductionManager(ctx.user.role)
      const isAssignedProofReader = ctx.user.role === 'PROOF_READER' && Boolean(
        await ctx.prisma.proofReview.findFirst({
          where: { submissionId: input.submissionId, reviewerId: ctx.user.id },
          select: { id: true },
        })
      )
      if (!isAuthor && !isEditor && !isAssignedProofReader) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Not authorized to view proof reviews for this submission' })
      }

      await moveOpenRoundsToNewestPdf(ctx.prisma, input.submissionId)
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
        // Authors see minimal info during PROOF_REVIEW status — but always
        // their own comments, when they were asked to check the proof.
        comments: isAuthor && r.reviewerId !== ctx.user.id ? null : r.comments,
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
      const isAuthor = review.submission.authorId === ctx.user.id || !!(await coAuthorAccess(ctx.prisma, ctx.user, review.submissionId))
      const isReviewer = review.reviewerId === ctx.user.id
      const isEditor = isProductionManager(ctx.user.role)

      if (!isAuthor && !isReviewer && !isEditor) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Not authorized to view this proof review' })
      }

      return {
        ...review,
        comments: isAuthor && !isReviewer ? null : review.comments,
      }
    }),

  // The paper's own author, and co-authors they let edit it, for the Assign
  // Reviewer picker. Separate from user.list, which is a staff directory
  // (and vendor-only for vendors).
  assignableAuthors: protectedProcedure
    .input(z.object({ submissionId: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      if (!isProductionManager(ctx.user.role))
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Only editors can assign proof reviewers' })
      const submission = await ctx.prisma.submission.findFirst({
        where: { id: input.submissionId, tenantId: ctx.user.tenantId },
        select: { id: true, authorId: true, coAuthorAccess: { where: { level: 'EDIT' }, select: { email: true } } },
      })
      if (!submission) throw new TRPCError({ code: 'NOT_FOUND' })
      const people = await ctx.prisma.user.findMany({
        where: {
          tenantId: ctx.user.tenantId, status: 'ACTIVE',
          OR: [
            { id: submission.authorId },
            ...submission.coAuthorAccess.map(g => ({ email: { equals: g.email, mode: 'insensitive' as const } })),
          ],
        },
        select: { id: true, firstName: true, lastName: true, email: true, role: true, tenantId: true },
      })
      const result: { id: string; firstName: string | null; lastName: string | null; role: 'AUTHOR' | 'CO_AUTHOR' }[] = []
      for (const p of people) {
        const isAuthor = p.id === submission.authorId
        if (!isAuthor && (await coAuthorAccess(ctx.prisma, p, submission.id)) !== 'EDIT') continue
        result.push({ id: p.id, firstName: p.firstName, lastName: p.lastName, role: isAuthor ? 'AUTHOR' : 'CO_AUTHOR' })
      }
      return result.sort((a, b) => a.role.localeCompare(b.role))
    }),

  // Assign a proof reviewer
  assign: protectedProcedure
    .input(
      z.object({
        submissionId: z.string().uuid(),
        reviewerId: z.string().uuid(),
        // Leave out to join the current round, or start the next one if
        // the current round is finished.
        round: z.number().int().min(1).optional(),
        // Which typeset PDF to proof. Defaults to the latest completed PDF.
        outputId: z.string().uuid().optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      if (!isProductionManager(ctx.user.role)) {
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
      // The paper's own author (or a co-author they let edit it) can always
      // check the proof — they work for no vendor, so the vendor rules don't
      // apply. Other authors can't: the paper isn't theirs to see.
      const ownPaper = reviewer.id === submission.authorId
        || (await coAuthorAccess(ctx.prisma, reviewer, submission.id)) === 'EDIT'
      if (!ownPaper) {
        await assertAssignable(ctx.prisma, reviewer, submission.publicationId, ctx.user.vendorId)

        if (!['SECTION_EDITOR', 'PRODUCTION_EDITOR', 'EDITOR_IN_CHIEF', 'PROOF_READER'].includes(reviewer.role)) {
          throw new TRPCError({ code: 'BAD_REQUEST', message: 'Proofs can only be assigned to the paper\'s author, a proofreader, production editor, section editor or editor-in-chief' })
        }
      }

      // A finished round has already moved the paper on: a reviewer added
      // to it would re-run that decision (an old "needs revision" sent the
      // paper back to typesetting every time).
      const rounds = await proofRounds(ctx.prisma, submission.id)
      const round = input.round ?? rounds.next
      if (round !== rounds.next && round !== rounds.open) {
        throw new TRPCError({ code: 'BAD_REQUEST', message: rounds.open
          ? `Round ${rounds.open} is still open: add the reviewer to it.`
          : `Round ${round} is finished. The next proof round is ${rounds.next}.` })
      }

      // There is nothing to proof without an actual typeset PDF. This used to
      // link the latest completed output of *any* format — the HTML/EPUB, or
      // even a leftover upload-normalisation DOCX — with no way to choose.
      const proofOutput = await ctx.prisma.output.findFirst({
        where: {
          submissionId: input.submissionId, status: 'COMPLETED', format: { in: [...PDF_OUTPUT_FORMATS] },
          ...(input.outputId ? { id: input.outputId } : {}),
        },
        orderBy: { generatedAt: 'desc' },
      })
      if (!proofOutput) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: input.outputId
            ? 'That output can\'t be proofed — choose a completed PDF for this submission.'
            : 'Cannot assign a proof reviewer — no typeset PDF has completed yet for this submission.',
        })
      }

      // Assigning a proofreader starts the proof-review stage (as assigning a
      // copy editor starts copy editing), so the decision below always lands
      // on a paper that is actually in PROOF_REVIEW.
      // DEF-21: checked whatever the stage. A reviewer added while the paper
      // was already in proof review used to get a PDF made before the
      // corrections.
      await assertReadyForProof(ctx.prisma, input.submissionId, proofOutput.id)
      if (submission.status === 'TYPESETTING') {
        await ctx.prisma.submission.update({
          where: { id: input.submissionId },
          data: {
            status: 'PROOF_REVIEW',
            workflowLogs: { create: {
              fromStatus: 'TYPESETTING', toStatus: 'PROOF_REVIEW', performedBy: ctx.user.id,
              note: 'Proof review started',
            } },
          },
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
            round,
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
            round,
            status: 'OPEN',
            outputId: proofOutput.id,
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
          metadata: { reviewerId: input.reviewerId, round },
        },
      })

      // Tell the person asked to check the proof (it used to be the author
      // every time, whoever was assigned).
      await ctx.queues[QUEUES.NOTIFICATION].add('proof-ready', {
        type: 'NOTIFICATION',
        to: [reviewer.email],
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
      const first = await ctx.prisma.proofReview.findUniqueOrThrow({ where: { id: input.id }, select: { submissionId: true } })
      await moveOpenRoundsToNewestPdf(ctx.prisma, first.submissionId)
      const review = await ctx.prisma.proofReview.findUniqueOrThrow({
        where: { id: input.id }, include: { output: { select: { generatedAt: true, createdAt: true, masterId: true } } },
      })

      // Only the assigned reviewer can submit
      if (review.reviewerId !== ctx.user.id) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Only the assigned reviewer can submit this proof review' })
      }

      if ((PROOF_DECIDED_STATUSES as readonly string[]).includes(review.status)) {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'This proof review has already been submitted' })
      }

      // Defense in depth alongside assign()'s own check: an APPROVED
      // decision must have an actual typeset output behind it.
      if (input.status === 'APPROVED' && !review.outputId) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Cannot approve — no typeset output is linked to this proof review.',
        })
      }
      // DEF-21: a PDF made before the manuscript last changed can't be
      // approved; asking for corrections to it is still fine.
      if (input.status === 'APPROVED' && review.output) {
        const stale = await pdfOutdatedBy(ctx.prisma, review.submissionId, review.output.generatedAt ?? review.output.createdAt, review.output.masterId)
        if (stale) throw new TRPCError({ code: 'BAD_REQUEST', message: `This PDF is out of date: ${stale[0].toLowerCase() + stale.slice(1)} after it was made. Once the paper is typeset again, this proof moves to the new PDF.` })
      }

      // The review's status *is* the decision. It used to be overwritten with
      // SUBMITTED, so the round check below could never see a rejection —
      // and "Needs revision" or "Reject" both moved the paper to APPROVED.
      // Serializable: two proofreaders submitting at once must not both read
      // the other as undecided and leave the paper stuck in PROOF_REVIEW.
      const { updatedReview, transition } = await ctx.prisma.$transaction(async (tx) => {
        const updatedReview = await tx.proofReview.update({
          where: { id: input.id },
          data: { status: input.status, comments: input.comments, submittedAt: new Date() },
          include: {
            submission: true,
            reviewer: { select: { id: true, email: true, firstName: true, lastName: true } },
          },
        })
        await tx.workflowLog.create({
          data: {
            submissionId: review.submissionId,
            toStatus: updatedReview.submission.status,
            performedBy: ctx.user.id,
            note: `Proof review submitted: ${input.status}`,
            metadata: { reviewId: input.id, decision: input.status, hasComments: !!input.comments },
          },
        })

        const round = await tx.proofReview.findMany({
          where: { submissionId: review.submissionId, round: review.round }, select: { status: true },
        })
        const decided = round.every(r => (PROOF_DECIDED_STATUSES as readonly string[]).includes(r.status))
        if (!decided || updatedReview.submission.status !== 'PROOF_REVIEW') {
          return { updatedReview, transition: null }
        }
        // Every reviewer approved → the workflow's next stage (a journal
        // article's APPROVED, a book's INDEXING, a chapter's
        // READY_FOR_ASSEMBLY). Any other decision → back to typesetting for
        // corrections.
        const outcomes = workflowFor(updatedReview.submission.workflowKey).proofOutcomes
          ?? { approved: 'APPROVED' as const, changes: 'TYPESETTING' as const }
        // Accepted corrections not yet in the text send it back to
        // typesetting even when every reviewer approved: the approved
        // version must be the corrected one.
        const pendingCorrections = await unappliedCorrections(tx, review.submissionId)
        const approved = round.every(r => r.status === 'APPROVED') && pendingCorrections === 0
        const toStatus = approved ? outcomes.approved : outcomes.changes
        await tx.submission.update({
          where: { id: review.submissionId },
          data: {
            status: toStatus,
            workflowLogs: { create: {
              fromStatus: 'PROOF_REVIEW', toStatus, performedBy: ctx.user.id,
              note: approved ? 'Proof approved'
                : pendingCorrections ? `Proof approved, but ${pendingCorrections} accepted correction(s) still to apply — returned to typesetting`
                : 'Proof needs corrections — returned to typesetting',
            } },
          },
        })
        return { updatedReview, transition: toStatus }
      }, { isolationLevel: 'Serializable' })

      if (transition) {
        await dispatchStageBots(ctx.prisma, ctx.queues, review.submissionId, transition)
        // No need to email the author about corrections they just asked for.
        const authorAskedForThem = updatedReview.submission.authorId === ctx.user.id && input.status !== 'APPROVED'
        if (transition === 'TYPESETTING' && !authorAskedForThem) {
          const author = await ctx.prisma.user.findUniqueOrThrow({
            where: { id: updatedReview.submission.authorId }, select: { email: true },
          })
          await ctx.queues[QUEUES.NOTIFICATION].add('proof-revision-requested', {
            type: 'NOTIFICATION',
            to: [author.email],
            template: 'PROOF_CHANGES_REQUESTED',
            data: { submissionId: review.submissionId, title: updatedReview.submission.title },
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
      const isEditor = isProductionManager(ctx.user.role)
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
          submission: { select: { id: true, title: true, status: true, authorId: true, tenantId: true, abstract: true, keywords: true, coAuthors: true, author: { select: { firstName: true, lastName: true } } } },
          reviewer:   { select: { id: true, email: true, firstName: true, lastName: true } },
          output:     true,
          queries:     { orderBy: { createdAt: 'asc' } },
          corrections: { orderBy: { createdAt: 'asc' } },
        },
      })

      const coAuthor   = await coAuthorAccess(ctx.prisma, ctx.user, review.submissionId)
      // A co-author with edit access works on the proof as the author does;
      // with view access they only look.
      const isAuthor   = review.submission.authorId === ctx.user.id || coAuthor === 'EDIT'
      const isReviewer = review.reviewerId === ctx.user.id
      const isEditor   = (isProductionManager(ctx.user.role) || ['PROOF_READER', 'TYPESETTER'].includes(ctx.user.role))
      if (!isAuthor && !isReviewer && !isEditor && !coAuthor)
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Not authorized for this proof' })
      if (review.submission.tenantId !== ctx.user.tenantId)
        throw new TRPCError({ code: 'FORBIDDEN' })

      // DEF-21: an open round shows the newest PDF of its kind.
      await moveOpenRoundsToNewestPdf(ctx.prisma, review.submissionId)
      const current = await ctx.prisma.proofReview.findUniqueOrThrow({ where: { id: review.id }, select: { output: true } })
      review.output = current.output
      if (review.outputId !== current.output?.id) review.outputId = current.output?.id ?? null

      let pdfUrl: string | null = null
      if (review.output?.minioKey) {
        pdfUrl = await ctx.minio.client.presignedGetObject(ctx.minio.bucket, review.output.minioKey, 3600)
      }

      // DEF-20: the last "apply corrections" run, so a failure in the
      // worker is seen by the people who asked for it.
      const lastApplyRow = isEditor ? await ctx.prisma.auditEvent.findFirst({
        where: { submissionId: review.submissionId, action: 'job', tool: { endsWith: '/CORRECTION_APPLY' } },
        orderBy: { createdAt: 'desc' },
        select: { ok: true, error: true, createdAt: true },
      }) : null
      const lastApply = lastApplyRow
        ? { ok: lastApplyRow.ok, at: lastApplyRow.createdAt, error: lastApplyRow.ok ? null : 'The correction bot stopped with an error. Try again; if it fails again, the corrections must be made by hand.' }
        : null

      // OBS-36: corrections here that change the same words as one in
      // another round, differently — for whoever decides them.
      const conflicts: Record<string, Array<{ who: string; targetText: string | null; newText: string | null; status: string }>> = {}
      if (isEditor) {
        const elsewhere = await ctx.prisma.proofCorrection.findMany({
          where: { submissionId: review.submissionId, proofReviewId: { not: review.id }, status: { in: ['OPEN', 'ACCEPTED'] } },
          select: { kind: true, targetText: true, newText: true, status: true, markedById: true },
        })
        const names = new Map((await ctx.prisma.user.findMany({
          where: { id: { in: [...new Set(elsewhere.map(e => e.markedById))] } }, select: { id: true, firstName: true, lastName: true, email: true },
        })).map(u => [u.id, [u.firstName, u.lastName].filter(Boolean).join(' ') || u.email]))
        for (const c of review.corrections) {
          if (!['OPEN', 'ACCEPTED'].includes(c.status)) continue
          const hits = elsewhere.filter(e => correctionsConflict(c, e))
          if (hits.length) conflicts[c.id] = hits.map(e => ({ who: names.get(e.markedById) ?? 'someone', targetText: e.targetText, newText: e.newText, status: e.status }))
        }
      }

      // OBS-38: the title, abstract, keywords and author names in the
      // typeset files come from the submission record, not the manuscript:
      // a correction to them must be made there too.
      const sub = review.submission
      const names = [
        [sub.author?.firstName, sub.author?.lastName].filter(Boolean).join(' '),
        ...(Array.isArray(sub.coAuthors) ? (sub.coAuthors as Array<{ name?: string }>).map(c => c?.name ?? '') : []),
      ].filter(Boolean)
      const recordFields: Record<string, string> = {}
      for (const c of review.corrections) {
        const t = c.targetText?.trim()
        if (!t || t.length < 3) continue
        const field = sub.title.includes(t) ? 'title'
          : sub.abstract?.includes(t) ? 'abstract'
          : sub.keywords.some(k => k.includes(t)) ? 'keywords'
          : names.some(n => n.includes(t)) ? 'author names' : null
        if (field) recordFields[c.id] = field
      }
      const { abstract: _a, keywords: _k, coAuthors: _c, author: _au, ...submissionOut } = sub

      return { review: { ...review, submission: submissionOut }, pdfUrl, role: { isAuthor, isReviewer, isEditor }, lastApply, conflicts, recordFields }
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
      if (!(isProductionManager(ctx.user.role) || ['COPY_EDITOR', 'TYPESETTER', 'PROOF_READER'].includes(ctx.user.role)))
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
        || (await coAuthorAccess(ctx.prisma, ctx.user, query.submissionId)) === 'EDIT'
      const isEditor = isProductionManager(ctx.user.role)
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
      if (!(isProductionManager(ctx.user.role) || ['COPY_EDITOR', 'TYPESETTER', 'PROOF_READER'].includes(ctx.user.role)))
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
        || (await coAuthorAccess(ctx.prisma, ctx.user, review.submissionId)) === 'EDIT'
      const isReviewer = review.reviewerId === ctx.user.id
      const isEditor   = isProductionManager(ctx.user.role)
      // Each round is one person's: the author marks corrections in the
      // round they were asked to check, never in a proofreader's (they
      // used to land in whichever round the author opened).
      // A co-author with edit access works in the author's round as the
      // author does.
      const authorsRound = review.reviewerId === review.submission.authorId
      if (!isReviewer && !isEditor && !(isAuthor && authorsRound)) {
        throw new TRPCError({ code: 'FORBIDDEN', message: isAuthor
          ? 'This is another reviewer’s proof. Mark your corrections in your own proof round.'
          : 'Only this round’s reviewer can mark corrections on it' })
      }
      if (review.submission.tenantId !== ctx.user.tenantId) throw new TRPCError({ code: 'FORBIDDEN' })
      if ((PROOF_DECIDED_STATUSES as readonly string[]).includes(review.status))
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
      // OBS-36: production staff and typesetters decide corrections; a
      // proofreader marks them but doesn't judge them, and a typesetter
      // doesn't judge their own.
      const manager = isProductionManager(ctx.user.role)
      if (!(manager || ctx.user.role === 'TYPESETTER'))
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Only production staff can action corrections' })
      const correction = await ctx.prisma.proofCorrection.findUniqueOrThrow({
        where: { id: input.correctionId },
        include: { proofReview: { include: { submission: { select: { tenantId: true } } } } },
      })
      if (correction.proofReview.submission.tenantId !== ctx.user.tenantId)
        throw new TRPCError({ code: 'FORBIDDEN' })
      if (!manager && correction.markedById === ctx.user.id && input.status !== 'APPLIED')
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Someone else decides on a correction you marked.' })
      // DEF-22: "made by hand" closes an accepted correction the bot can't
      // place (say, a title the Word file words differently).
      if (input.status === 'APPLIED' && correction.status !== 'ACCEPTED')
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Only an accepted correction can be marked as made.' })
      // Two accepted changes to the same words can't both be applied.
      if (input.status === 'ACCEPTED') {
        const others = await ctx.prisma.proofCorrection.findMany({
          where: { submissionId: correction.submissionId, status: 'ACCEPTED', id: { not: correction.id } },
          select: { kind: true, targetText: true, newText: true },
        })
        const clash = others.find(o => correctionsConflict(correction, o))
        if (clash)
          throw new TRPCError({ code: 'CONFLICT', message: `Another accepted correction already changes “${clash.targetText}” differently. Reject one of the two first.` })
      }

      return ctx.prisma.proofCorrection.update({
        where: { id: input.correctionId },
        data: {
          status:       input.status,
          resolvedById: ctx.user.id,
          resolvedAt:   new Date(),
          // OBS-45: the proofreader's note (and any bot note) stays; how it
          // was made is added after it.
          ...(input.status === 'APPLIED' ? { note: withNote(correction.note, 'Made by hand.') } : {}),
        },
      })
    }),

  // OBS-38: the title, abstract and keywords in the typeset files come from
  // the submission record. An accepted correction to them is made there
  // too, by production staff (W15 brings a full details editor).
  applyToRecord: protectedProcedure
    .input(z.object({ correctionId: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      if (!isProductionManager(ctx.user.role) || ctx.user.vendorId)
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Only the publisher’s production staff change the submission record' })
      const c = await ctx.prisma.proofCorrection.findFirst({
        where: { id: input.correctionId, proofReview: { submission: { tenantId: ctx.user.tenantId } } },
        include: { proofReview: { include: { submission: { select: { id: true, title: true, abstract: true, keywords: true, status: true, workflowKey: true } } } } },
      })
      if (!c) throw new TRPCError({ code: 'NOT_FOUND' })
      if (!['ACCEPTED', 'APPLIED'].includes(c.status))
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Accept the correction first.' })
      const sub = c.proofReview.submission
      if (sub.status === 'PUBLISHED') throw new TRPCError({ code: 'BAD_REQUEST', message: 'The article is published: a change now needs a correction notice.' })
      const target = c.targetText?.trim()
      if (!target || !['REPLACE', 'DELETE', 'INSERT'].includes(c.kind) || (c.kind !== 'DELETE' && !c.newText))
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Only a replacement, deletion or insertion with its text can be made in the record.' })
      const replacement = c.kind === 'DELETE' ? '' : c.kind === 'INSERT' ? target + c.newText : c.newText!
      const once = (text: string) => text.split(target).length === 2
      const swap = (text: string) => text.replace(target, () => replacement).replace(/\s{2,}/g, ' ').trim()
      let field: 'title' | 'abstract' | 'keywords'
      const data: { title?: string; abstract?: string; keywords?: string[] } = {}
      if (once(sub.title)) { field = 'title'; data.title = swap(sub.title) }
      else if (sub.abstract && once(sub.abstract)) { field = 'abstract'; data.abstract = swap(sub.abstract) }
      else if (sub.keywords.filter(k => k.includes(target)).length === 1) {
        field = 'keywords'; data.keywords = sub.keywords.map(k => (k.includes(target) ? swap(k) : k)).filter(Boolean)
      } else throw new TRPCError({ code: 'BAD_REQUEST', message: `“${target}” isn’t found exactly once in the title, abstract or keywords.` })
      await ctx.prisma.submission.update({
        where: { id: sub.id },
        data: { ...data, workflowLogs: { create: {
          fromStatus: sub.status, toStatus: sub.status, performedBy: ctx.user.id,
          note: `Proof correction made in the ${field}: “${target}” → “${c.kind === 'DELETE' ? '' : replacement}”`,
          // Read by pdfOutdatedBy: PDFs made before this are out of date.
          metadata: { recordChange: field, correctionId: c.id },
        } } },
      })
      // DEF-22: the change is made, so the correction is done. It used to
      // stay accepted ("not in the text"), since the Word file words the
      // title differently, and blocked the next round.
      if (c.status === 'ACCEPTED') await ctx.prisma.proofCorrection.update({
        where: { id: c.id },
        data: { status: 'APPLIED', resolvedById: ctx.user.id, resolvedAt: new Date(), note: withNote(c.note, `Made in the ${field} of the submission record.`) },
      })
      // The master takes these from the record too: rebuild it, as after
      // applying corrections to the manuscript (OBS-39).
      const kind = masterKindFor(sub.workflowKey)
      const rebuilt = !!kind && kind !== 'assembled' && mastersOpenAt(sub.workflowKey, sub.status) && await hasMaster(ctx.prisma, sub.id)
      if (rebuilt) await queueMasterBuild(ctx.prisma, ctx.queues, sub.id, {
        action: 'build', generate: [], createdById: ctx.user.id, note: `Rebuilt after the ${field} changed`,
      })
      return { field, rebuilt }
    }),

  // Run the Correction Applier bot: applies every ACCEPTED correction to the
  // latest DOCX manuscript as a new version, marks them APPLIED, and flags
  // anything it cannot locate for manual application.
  applyCorrections: protectedProcedure
    .input(z.object({ submissionId: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      if (!(isProductionManager(ctx.user.role) || ctx.user.role === 'TYPESETTER'))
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
      const isEditor = isProductionManager(ctx.user.role)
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
      const isAuthor = submission.authorId === ctx.user.id || !!(await coAuthorAccess(ctx.prisma, ctx.user, submission.id))
      const isEditor = isProductionManager(ctx.user.role)
      const isAssignedProofReader = ctx.user.role === 'PROOF_READER' && Boolean(
        await ctx.prisma.proofReview.findFirst({
          where: { submissionId: input.submissionId, reviewerId: ctx.user.id },
          select: { id: true },
        })
      )
      if (!isAuthor && !isEditor && !isAssignedProofReader) {
        throw new TRPCError({ code: 'FORBIDDEN' })
      }

      // DOCX outputs are leftovers of the retired upload "normalisation" job
      // — never a typeset output (see typesetting.ts TYPESET_OUTPUTS).
      return ctx.prisma.output.findMany({
        where: { submissionId: input.submissionId, status: 'COMPLETED', format: { not: 'DOCX' } },
        orderBy: { generatedAt: 'desc' },
      })
    }),
})
