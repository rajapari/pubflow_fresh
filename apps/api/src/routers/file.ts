// The file service's API (W2): a work's version history, comparing any two
// versions, restoring one, checking the file out and back in, and the
// access token a WOPI editor (Collabora Online) opens the file with.
// Saving itself is in lib/file-service.ts.
import { z } from 'zod'
import { TRPCError } from '@trpc/server'
import { isAuthorRole } from '@pubflow/types'
import { router, protectedProcedure } from '../trpc/procedures.js'
import { canAccessManuscript, mayUploadManuscript } from '../lib/submission-access.js'
import { isBlindReviewer } from '../lib/blind-review.js'
import {
  LOCK_TTL_MS, activeLock, assertNotLockedByOther, checkIn, checkOut, diffParagraphs, diffStats, notifyApprovers,
  paragraphs, saveVersion,
} from '../lib/file-service.js'
import { MinioStorage } from '../plugins/minio.js'
import { signWopiToken } from '../routes/wopi.js'
import type { Context } from '../trpc/context.js'

/** Supervisors may check in a file someone else left checked out. */
const MAY_BREAK_LOCKS = ['SUPER_ADMIN', 'EDITOR_IN_CHIEF', 'PRODUCTION_EDITOR', 'PUBLISHER_MANAGER']
const MAX_COMPARE_BYTES = 50 * 1024 * 1024

type Ctx = Context & { user: NonNullable<Context['user']> }

/** The work, if the caller may open its files (not a blind reviewer). */
async function openWork(ctx: Ctx, submissionId: string) {
  const sub = await ctx.prisma.submission.findFirst({
    where: { id: submissionId, tenantId: ctx.user.tenantId },
    select: { id: true, tenantId: true, title: true, status: true, workflowKey: true, authorId: true, publicationId: true },
  })
  if (!sub) throw new TRPCError({ code: 'NOT_FOUND' })
  if (!(await canAccessManuscript(ctx.prisma, ctx.user, sub))) throw new TRPCError({ code: 'FORBIDDEN' })
  if (await isBlindReviewer(ctx.prisma, ctx.user, sub))
    throw new TRPCError({ code: 'FORBIDDEN', message: 'This journal uses double-blind review: the version history is not shown to reviewers.' })
  return sub
}

const lockView = (lock: Awaited<ReturnType<typeof activeLock>>, userId: string) => lock && ({
  holder: [lock.user.firstName, lock.user.lastName].filter(Boolean).join(' ') || lock.user.email,
  mine: lock.userId === userId, since: lock.acquiredAt, until: lock.expiresAt,
})

export const fileRouter = router({
  /** Every version, newest first: who, which role, which stage, how. */
  history: protectedProcedure
    .input(z.object({ submissionId: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      const sub = await openWork(ctx, input.submissionId)
      const [versions, masters, lock] = await Promise.all([
        ctx.prisma.manuscript.findMany({
          where: { submissionId: sub.id },
          orderBy: [{ isLatest: 'desc' }, { uploadedAt: 'desc' }],
          select: {
            id: true, version: true, isLatest: true, format: true, fileSizeBytes: true, uploadedAt: true,
            source: true, stage: true, savedByRole: true, baseVersionId: true, restoredFromId: true, conflict: true,
            approvalStatus: true, diffStats: true,
            uploadedBy: { select: { id: true, firstName: true, lastName: true, email: true } },
          },
        }),
        ctx.prisma.contentMaster.findMany({
          where: { submissionId: sub.id },
          orderBy: { createdAt: 'desc' },
          select: { id: true, version: true, kind: true, status: true, source: true, isLatest: true, note: true, createdAt: true,
            createdBy: { select: { firstName: true, lastName: true, email: true } } },
        }),
        activeLock(ctx.prisma, sub.id),
      ])
      return { versions, masters, lock: lockView(lock, ctx.user.id) }
    }),

  /** Two versions side by side, paragraph by paragraph. */
  compare: protectedProcedure
    .input(z.object({ fromId: z.string().uuid(), toId: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      const [a, b] = await Promise.all([input.fromId, input.toId].map(id =>
        ctx.prisma.manuscript.findFirst({ where: { id, submission: { tenantId: ctx.user.tenantId } } })))
      if (!a || !b || a.submissionId !== b.submissionId) throw new TRPCError({ code: 'NOT_FOUND' })
      await openWork(ctx, a.submissionId)
      if (a.fileSizeBytes > MAX_COMPARE_BYTES || b.fileSizeBytes > MAX_COMPARE_BYTES)
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'These files are too large to compare here.' })
      const [ta, tb] = await Promise.all([a, b].map(async m => paragraphs(await ctx.minio.download(m.minioKey), m.format)))
      if (!ta || !tb)
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Only Word, ODT, Markdown and LaTeX versions can be compared as text.' })
      const parts = diffParagraphs(ta, tb)
      const stats = diffStats(parts)
      // Remember what changed between a version and the one before it.
      const before = b.version > 1 && a.version === b.version - 1 || b.baseVersionId === a.id || b.restoredFromId === a.id
      if (before && !b.diffStats) await ctx.prisma.manuscript.update({ where: { id: b.id }, data: { diffStats: stats } })
      return { stats, parts: parts.slice(0, 5000), truncated: parts.length > 5000 }
    }),

  /** An earlier version back as the newest: a new version, so nothing is
   *  lost. From production on the author's side proposes it for approval. */
  restore: protectedProcedure
    .input(z.object({ manuscriptId: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      const old = await ctx.prisma.manuscript.findFirst({ where: { id: input.manuscriptId, submission: { tenantId: ctx.user.tenantId } } })
      if (!old) throw new TRPCError({ code: 'NOT_FOUND' })
      const sub = await openWork(ctx, old.submissionId)
      if (old.isLatest) throw new TRPCError({ code: 'BAD_REQUEST', message: 'This is already the version in use.' })
      if (old.approvalStatus === 'PENDING')
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'This version is waiting for approval; approve it instead.' })
      if (!(await mayUploadManuscript(ctx.prisma, ctx.user, sub)))
        throw new TRPCError({ code: 'FORBIDDEN', message: 'You cannot replace the manuscript at this stage' })
      await assertNotLockedByOther(ctx.prisma, ctx.user, sub.id)
      const name = old.minioKey.split('/').pop() ?? 'manuscript'
      const key = MinioStorage.siblingKey(old.minioKey, `restored-${Date.now()}-${name}`)
      await ctx.minio.putObject(key, await ctx.minio.download(old.minioKey))
      const saved = await saveVersion(ctx.prisma, ctx.queues, {
        submissionId: sub.id, key, size: old.fileSizeBytes, format: old.format,
        actor: { id: ctx.user.id, role: ctx.user.role }, authorSide: sub.authorId === ctx.user.id || isAuthorRole(ctx.user.role),
        source: 'restore', restoredFromId: old.id,
      })
      if (saved.pendingApproval) await notifyApprovers(ctx.prisma, ctx.queues, sub, ctx.user).catch(() => {})
      return { manuscriptId: saved.manuscript.id, version: saved.latest ? saved.manuscript.version : null, pendingApproval: saved.pendingApproval }
    }),

  /** Check the file out: nobody else replaces it until it is checked back
   *  in or the check-out runs out (30 minutes, renewed by checking out again). */
  checkOut: protectedProcedure
    .input(z.object({ submissionId: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      const sub = await openWork(ctx, input.submissionId)
      if (!(await mayUploadManuscript(ctx.prisma, ctx.user, sub)))
        throw new TRPCError({ code: 'FORBIDDEN', message: 'You cannot change the manuscript at this stage, so there is nothing to check out' })
      const lock = await checkOut(ctx.prisma, ctx.user, sub.id)
      return { until: lock.expiresAt, minutes: LOCK_TTL_MS / 60_000 }
    }),

  checkIn: protectedProcedure
    .input(z.object({ submissionId: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      const sub = await openWork(ctx, input.submissionId)
      return checkIn(ctx.prisma, ctx.user, sub.id, { force: MAY_BREAK_LOCKS.includes(ctx.user.role) })
    }),

  /** For a WOPI editor (Collabora Online): where the file is and the token
   *  to open it with. The token names this person, the work and the version
   *  the session starts from. */
  wopiAccess: protectedProcedure
    .input(z.object({ submissionId: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      const sub = await openWork(ctx, input.submissionId)
      const latest = await ctx.prisma.manuscript.findFirst({ where: { submissionId: sub.id, isLatest: true }, select: { id: true } })
      if (!latest) throw new TRPCError({ code: 'NOT_FOUND', message: 'No manuscript uploaded yet' })
      const { token, expires } = signWopiToken({ u: ctx.user.id, t: ctx.user.tenantId, s: sub.id, b: latest.id })
      const base = process.env.API_URL ?? 'http://localhost:3001'
      return { wopiSrc: `${base.replace(/\/+$/, '')}/wopi/files/${sub.id}`, accessToken: token, accessTokenTtl: expires }
    }),
})
