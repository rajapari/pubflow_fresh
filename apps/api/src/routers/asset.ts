import { z } from 'zod'
import { TRPCError } from '@trpc/server'
import { router, protectedProcedure } from '../trpc/procedures.js'
import { authorMayWrite, coAuthorAccess } from '../lib/submission-access.js'
import { MinioStorage } from '../plugins/minio.js'
import {
  acceptedAssetMimeTypes, ARTWORK_QA_ASSET_TYPES, CHECKED_ARTWORK_MIME_TYPES, QUEUES, isEditorialStaff, isProductionManager, workflowFor, type AssetType,
  PRODUCTION_STATUSES,
} from '@pubflow/types'
import { checkAsset, minioReader } from '../lib/file-inspect.js'
import { notifyRole } from '../lib/bot-dispatch.js'
import { refreshArtwork } from '../lib/content-master.js'
import type { Prisma } from '@pubflow/db'

function assertAcceptedType(assetType: AssetType, mimeType: string, filename: string) {
  const accepted = acceptedAssetMimeTypes(assetType)
  if (!accepted[mimeType]) {
    const kind = assetType === 'SUPPLEMENTARY' ? 'supplementary file' : 'artwork'
    const list = [...new Set(Object.values(accepted))].join(', ')
    throw new TRPCError({ code: 'BAD_REQUEST', message: `"${filename}" isn't an accepted ${kind} format. Accepted: ${list}.` })
  }
}

// Production managers include a book's project editor and the publisher
// manager (X5); a cover designer and a rights manager see the files of the
// books they are assigned to (the scoped client finds only those).
const ASSET_EDITOR_ROLES = ['SUPER_ADMIN', 'ARTWORK_EDITOR', 'SECTION_EDITOR', 'EDITOR_IN_CHIEF', 'PRODUCTION_EDITOR', 'VENDOR_MANAGER',
  'PUBLISHER_MANAGER', 'PROJECT_EDITOR', 'COVER_DESIGNER', 'RIGHTS_PERMISSIONS_MANAGER']

/** Drop notes that no longer apply, keeping everything else. */
function metadataWithout(metadata: Prisma.JsonValue, ...keys: string[]): Prisma.InputJsonValue {
  const m = metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? metadata : {}
  return Object.fromEntries(Object.entries(m).filter(([k]) => !keys.includes(k))) as Prisma.InputJsonValue
}

export const assetRouter = router({
  // List assets for a submission
  listForSubmission: protectedProcedure
    .input(z.object({ submissionId: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      const submission = await ctx.prisma.submission.findFirst({
        where: { id: input.submissionId, tenantId: ctx.user.tenantId },
      })
      if (!submission) throw new TRPCError({ code: 'NOT_FOUND' })

      // Only author and editors can view assets
      if (submission.authorId !== ctx.user.id && !ASSET_EDITOR_ROLES.includes(ctx.user.role)
          && !(await coAuthorAccess(ctx.prisma, ctx.user, submission.id))) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Not authorized to view assets for this submission' })
      }

      return ctx.prisma.asset.findMany({
        where: { submissionId: input.submissionId },
        include: { uploadedBy: { select: { id: true, email: true, firstName: true, lastName: true } } },
        orderBy: { uploadedAt: 'desc' },
      })
    }),

  // Get single asset details
  byId: protectedProcedure
    .input(z.object({ id: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      const asset = await ctx.prisma.asset.findFirst({
        where: { id: input.id, submission: { tenantId: ctx.user.tenantId } },
        include: {
          submission: { select: { id: true, title: true, status: true, authorId: true } },
          uploadedBy: { select: { id: true, email: true, firstName: true, lastName: true } },
        },
      })
      if (!asset) throw new TRPCError({ code: 'NOT_FOUND' })

      // Verify access
      if (asset.submission.authorId !== ctx.user.id && !ASSET_EDITOR_ROLES.includes(ctx.user.role)
          && !(await coAuthorAccess(ctx.prisma, ctx.user, asset.submissionId))) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Not authorized to view this asset' })
      }

      return asset
    }),

  // Get presigned URL for asset upload
  getUploadUrl: protectedProcedure
    .input(
      z.object({
        submissionId: z.string().uuid(),
        filename: z.string().min(1),
        mimeType: z.string(),
        assetType: z.enum(['FIGURE', 'TABLE', 'SUPPLEMENTARY', 'GRAPHICAL_ABSTRACT', 'COVER']),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const submission = await ctx.prisma.submission.findFirst({
        where: { id: input.submissionId, tenantId: ctx.user.tenantId },
        include: { publication: { select: { title: true, publisher: { select: { name: true } } } } },
      })
      if (!submission) throw new TRPCError({ code: 'NOT_FOUND' })

      // The author, the artwork editor and a book's project editor upload;
      // a cover designer uploads covers only (X5), at any stage they work on.
      const coverDesigner = ctx.user.role === 'COVER_DESIGNER'
      if (coverDesigner && input.assetType !== 'COVER')
        throw new TRPCError({ code: 'FORBIDDEN', message: 'A cover designer uploads covers only' })
      if (submission.authorId !== ctx.user.id && !coverDesigner
          && !['ARTWORK_EDITOR', 'SUPER_ADMIN', 'PROJECT_EDITOR', 'PUBLISHER_MANAGER'].includes(ctx.user.role)
          && (await coAuthorAccess(ctx.prisma, ctx.user, submission.id)) !== 'EDIT') {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Not authorized to upload assets for this submission' })
      }

      // DRAFT/SUBMITTED: authors attach figures, supplementary material and the
      // graphical abstract with the manuscript so the intake bot can classify
      // them. ACCEPTED/ARTWORK_PROCESSING: production-stage artwork uploads.
      // Books (X4): also wherever the author writes the manuscript
      // (manuscript delivery, the editing rounds, a volume's front matter).
      // REVISION_REQUIRED: a revision often brings new or redrawn figures.
      const UPLOAD_STATUSES = ['DRAFT', 'SUBMITTED', 'REVISION_REQUIRED', 'ACCEPTED', 'ARTWORK_PROCESSING']
      const bookWriting = (workflowFor(submission.workflowKey).publicationTypes as readonly string[]).includes('BOOK') && authorMayWrite(submission)
      if (!UPLOAD_STATUSES.includes(submission.status) && !bookWriting && !coverDesigner) {
        throw new TRPCError({ code: 'BAD_REQUEST', message: `Asset upload not allowed while submission is ${submission.status}` })
      }
      assertAcceptedType(input.assetType, input.mimeType, input.filename)

      // Assets live under the same publisher/journal tree as the manuscript:
      // {tenant}/{publisher}/{journal}/{submission}/assets/{file}
      const minioKey = MinioStorage.buildKey(
        submission.tenantId, input.submissionId, input.filename, {
          publisher: submission.publication?.publisher?.name,
          journal:   submission.publication?.title,
          subfolder: 'assets',
        })

      const url = await ctx.minio.getPresignedUrl(minioKey)

      return { url, minioKey, uploadPath: minioKey }
    }),

  // Confirm asset upload and queue processing
  confirmUpload: protectedProcedure
    .input(
      z.object({
        submissionId: z.string().uuid(),
        assetId: z.string().uuid(),
        minioKey: z.string(),
        filename: z.string().min(1),
        mimeType: z.string(),
        fileSizeBytes: z.number().min(0),
        assetType: z.enum(['FIGURE', 'TABLE', 'SUPPLEMENTARY', 'GRAPHICAL_ABSTRACT', 'COVER']),
        figureLabel: z.string().optional(),
        altText: z.string().optional(),
        caption: z.string().optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const submission = await ctx.prisma.submission.findFirst({
        where: { id: input.submissionId, tenantId: ctx.user.tenantId },
      })
      if (!submission) throw new TRPCError({ code: 'NOT_FOUND' })

      if (submission.authorId !== ctx.user.id && ctx.user.role !== 'ARTWORK_EDITOR' && ctx.user.role !== 'SUPER_ADMIN'
          && (await coAuthorAccess(ctx.prisma, ctx.user, submission.id)) !== 'EDIT') {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Not authorized to confirm uploads for this submission' })
      }

      // Verify the object actually exists (and was uploaded under this
      // submission's own key prefix) before registering it — otherwise a
      // caller could point minioKey at any object, including another
      // tenant's, and have it processed/stored under this submission.
      const expectedPrefix = `${ctx.user.tenantId}/`
      if (!input.minioKey.startsWith(expectedPrefix)) {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Invalid storage key for this tenant' })
      }
      assertAcceptedType(input.assetType, input.mimeType, input.filename)
      let size: number
      try {
        size = (await ctx.minio.client.statObject(ctx.minio.bucket, input.minioKey)).size
      } catch {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'File upload verification failed' })
      }

      // Check the bytes, not just the name: an empty JPEG used to fail the
      // input schema (fileSizeBytes min 1) with an unreadable validation
      // dump, and a text file renamed .png was stored as a "figure".
      const verdict = await checkAsset(minioReader(ctx.minio.client, ctx.minio.bucket, input.minioKey, size), input.mimeType)
      if (!verdict.ok) {
        await ctx.minio.client.removeObject(ctx.minio.bucket, input.minioKey).catch(() => {})
        throw new TRPCError({ code: 'BAD_REQUEST', message: `"${input.filename}": ${verdict.message}` })
      }

      const runQa = ARTWORK_QA_ASSET_TYPES.includes(input.assetType) && CHECKED_ARTWORK_MIME_TYPES.includes(input.mimeType)

      // assetId comes from the client, so the update branch below must never
      // reach an asset that belongs to another submission (or tenant).
      const existing = await ctx.prisma.asset.findUnique({ where: { id: input.assetId }, select: { submissionId: true, figureLabel: true, filename: true } })
      if (existing && existing.submissionId !== input.submissionId) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Not authorized to replace this asset' })
      }

      // Files with no automated check (supplementary material) stay PENDING for the editor, with the reason recorded.
      const qaNote = runQa ? {} : {
        qa: 'Supplementary file — no artwork checks apply. Review it manually.',
      }

      // Update or create asset
      const asset = await ctx.prisma.asset.upsert({
        where: { id: input.assetId },
        create: {
          id: input.assetId,
          submissionId: input.submissionId,
          uploadedById: ctx.user.id,
          filename: input.filename,
          assetType: input.assetType,
          minioKey: input.minioKey,
          mimeType: input.mimeType,
          fileSizeBytes: size,
          figureLabel: input.figureLabel,
          altText: input.altText,
          caption: input.caption,
          status: 'PENDING',
          metadata: qaNote,
        },
        update: {
          minioKey: input.minioKey,
          filename: input.filename,
          mimeType: input.mimeType,
          fileSizeBytes: size,
          figureLabel: input.figureLabel,
          altText: input.altText,
          caption: input.caption,
          uploadedAt: new Date(),
          status: 'PENDING',
          // A new file needs a fresh look (and a fresh preview).
          reviewedAt: null,
          reviewedById: null,
          minioKeyProcessed: null,
          // OBS-42: the caption and alt text were written for the old file.
          // Flagged until someone checks them (approve or updateDetails).
          metadata: existing
            ? { ...qaNote, captionCheck: { replacedAt: new Date().toISOString(), previousFile: existing.filename } }
            : qaNote,
        },
      })

      // Resolution (DPI) is what's checked, not colour mode — RGB is normal
      // for figures, and a blanket CMYK requirement flagged nearly every
      // web-ready figure. Same tasks as the artwork-stage QA in bot-dispatch.
      if (runQa) {
        await ctx.queues.image.add('image-process', {
          type: 'IMAGE',
          assetId: input.assetId,
          submissionId: input.submissionId,
          inputMinioKey: input.minioKey,
          tasks: ['VALIDATE_DPI', 'EXTRACT_METADATA', 'GENERATE_THUMBNAIL'],
          // Minimum dpi comes from the journal's production settings (image bot).
        })
      }

      // OBS-25: the artwork editors hear that a replacement has come.
      if (existing && submission.status !== 'DRAFT' && !ASSET_EDITOR_ROLES.includes(ctx.user.role)) {
        await notifyRole(ctx.prisma, ctx.queues, submission.id, ['ARTWORK_EDITOR'], 'ARTWORK_REPLACED',
          { figure: existing.figureLabel || existing.filename })
      }

      return asset
    }),

  // Run the intake classifier over all of a submission's uploaded files. It
  // separates SUPPLEMENTARY material and the single GRAPHICAL_ABSTRACT and links
  // them to the submission so they ride along with the final deliverable.
  classifyIntake: protectedProcedure
    .input(z.object({
      submissionId: z.string().uuid(),
      useVision: z.boolean().default(true),
    }))
    .mutation(async ({ ctx, input }) => {
      const submission = await ctx.prisma.submission.findFirst({
        where: { id: input.submissionId, tenantId: ctx.user.tenantId },
      })
      if (!submission) throw new TRPCError({ code: 'NOT_FOUND' })

      const isEditor = ['SUPER_ADMIN', 'EDITOR_IN_CHIEF', 'SECTION_EDITOR', 'ARTWORK_EDITOR', 'PRODUCTION_EDITOR', 'VENDOR_MANAGER', 'VENDOR_MANAGER'].includes(ctx.user.role)
      if (submission.authorId !== ctx.user.id && !isEditor
          && (await coAuthorAccess(ctx.prisma, ctx.user, submission.id)) !== 'EDIT') {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Not authorized to classify this submission' })
      }

      const assets = await ctx.prisma.asset.findMany({
        where: { submissionId: input.submissionId },
        select: {
          id: true, minioKey: true, filename: true,
          mimeType: true, fileSizeBytes: true, uploadedById: true,
        },
      })
      if (assets.length === 0) {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'No uploaded files to classify' })
      }

      await ctx.queues.intake.add('classify-intake', {
        type: 'INTAKE',
        submissionId: input.submissionId,
        useVision: input.useVision,
        files: assets.map((a) => ({
          assetId: a.id,
          minioKey: a.minioKey,
          filename: a.filename,
          mimeType: a.mimeType,
          sizeBytes: a.fileSizeBytes,
          uploadedById: a.uploadedById,
        })),
      })

      return { queued: assets.length }
    }),

  // Approve asset (editors only)
  approve: protectedProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      if (!ASSET_EDITOR_ROLES.includes(ctx.user.role)) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Only artwork editors can approve assets' })
      }
      const existing = await ctx.prisma.asset.findFirst({
        where: { id: input.id, submission: { tenantId: ctx.user.tenantId } },
      })
      if (!existing) throw new TRPCError({ code: 'NOT_FOUND' })

      const approved = await ctx.prisma.asset.update({
        where: { id: input.id },
        data: {
          status: 'APPROVED',
          // Recorded so the image-check bot can't undo it on a later run.
          reviewedAt: new Date(),
          reviewedById: ctx.user.id,
          // Approving confirms the caption check too: the page asks first.
          metadata: metadataWithout(existing.metadata, 'qa', 'rejectionReason', 'rejectedAt', 'captionCheck'),
        },
      })
      // F0: the approved file goes into the typeset files.
      if (existing.assetType === 'FIGURE')
        await refreshArtwork(ctx.prisma, ctx.queues, existing.submissionId, ctx.user.id, `Artwork approved: ${existing.figureLabel || existing.filename}`)
      return approved
    }),

  // OBS-42: correct a figure's label, caption or alt text — say, after a
  // replacement file the old caption no longer fits. There was no way to
  // change them once uploaded. Artwork staff, or the paper's author until
  // publication. Saving also clears the "check the caption" flag.
  updateDetails: protectedProcedure
    .input(z.object({
      id: z.string().uuid(),
      figureLabel: z.string().max(100).optional(),
      caption: z.string().max(5000).optional(),
      altText: z.string().max(2000).optional(),
    }))
    .mutation(async ({ ctx, input }) => {
      const asset = await ctx.prisma.asset.findFirst({
        where: { id: input.id, submission: { tenantId: ctx.user.tenantId } },
        include: { submission: { select: { authorId: true, status: true } } },
      })
      if (!asset) throw new TRPCError({ code: 'NOT_FOUND' })
      const editor = ASSET_EDITOR_ROLES.includes(ctx.user.role)
      const author = asset.submission.authorId === ctx.user.id
      if (!editor && !author)
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Only artwork staff or the author change a figure’s details' })
      if (asset.submission.status === 'PUBLISHED')
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'The article is published: a change now needs a correction notice.' })
      const clean = (v: string | undefined) => (v === undefined ? undefined : v.trim() || null)
      const updated = await ctx.prisma.asset.update({
        where: { id: asset.id },
        data: {
          figureLabel: clean(input.figureLabel), caption: clean(input.caption), altText: clean(input.altText),
          metadata: metadataWithout(asset.metadata, 'captionCheck'),
        },
      })
      // F0 (OBS-43): an approved figure's label, caption and alt text are
      // what the typeset files show, so a change rebuilds the master's
      // figures, and PDFs made before it are out of date.
      const changed = (['figureLabel', 'caption', 'altText'] as const).some(k => (updated[k] ?? null) !== (asset[k] ?? null))
      if (changed && asset.status === 'APPROVED' && asset.assetType === 'FIGURE')
        await refreshArtwork(ctx.prisma, ctx.queues, asset.submissionId, ctx.user.id, `Figure details changed: ${updated.figureLabel || asset.filename}`)
      return updated
    }),

  // Reject asset with revision feedback (editors only)
  reject: protectedProcedure
    .input(z.object({ id: z.string().uuid(), reason: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      if (!ASSET_EDITOR_ROLES.includes(ctx.user.role)) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Only artwork editors can reject assets' })
      }
      const existing = await ctx.prisma.asset.findFirst({
        where: { id: input.id, submission: { tenantId: ctx.user.tenantId } },
      })
      if (!existing) throw new TRPCError({ code: 'NOT_FOUND' })

      const updated = await ctx.prisma.asset.update({
        where: { id: input.id },
        data: {
          status: 'NEEDS_REVISION',
          reviewedAt: new Date(),
          reviewedById: ctx.user.id,
          // Merge, don't replace: the QA results stay visible beside the reason.
          metadata: {
            ...((existing.metadata && typeof existing.metadata === 'object' && !Array.isArray(existing.metadata))
              ? existing.metadata as Record<string, unknown> : {}),
            rejectionReason: input.reason,
            rejectedAt: new Date().toISOString(),
          } as Prisma.InputJsonValue,
        },
      })
      // The author is the one who can send a new version (they used to
      // hear nothing).
      await ctx.queues[QUEUES.NOTIFICATION].add('artwork-replacement', {
        type: 'NOTIFICATION', to: [], template: 'ARTWORK_REPLACEMENT_REQUESTED',
        data: { submissionId: existing.submissionId, assetId: existing.id, figure: existing.figureLabel || existing.filename, reason: input.reason },
      })
      return updated
    }),

  // List all assets across submissions (for artwork editors/section editors)
  listAll: protectedProcedure
    .input(z.object({
      status: z.enum(['PENDING', 'PROCESSING', 'APPROVED', 'REJECTED', 'NEEDS_REVISION']).optional(),
      statuses: z.array(z.enum(['PENDING', 'PROCESSING', 'APPROVED', 'REJECTED', 'NEEDS_REVISION'])).optional(),
      assetType: z.enum(['FIGURE', 'TABLE', 'SUPPLEMENTARY', 'GRAPHICAL_ABSTRACT', 'COVER']).optional(),
      // Only papers in production (OBS-18): figures of a paper still in
      // review or revision aren't the artwork editor's yet, and finished
      // papers' figures need nothing more.
      inProgressOnly: z.boolean().optional(),
      page: z.number().min(1).default(1),
      limit: z.number().min(1).max(100).default(20),
    }))
    .query(async ({ ctx, input }) => {
      if (!ASSET_EDITOR_ROLES.includes(ctx.user.role))
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Only editors can list all assets' })

      const where: Record<string, unknown> = {
        submission: {
          tenantId: ctx.user.tenantId,
          ...(input.inProgressOnly ? { status: { in: [...PRODUCTION_STATUSES] } } : {}),
        },
      }
      if (input.status) where['status'] = input.status
      else if (input.statuses?.length) where['status'] = { in: input.statuses }
      if (input.assetType) where['assetType'] = input.assetType

      const [assets, total] = await Promise.all([
        ctx.prisma.asset.findMany({
          where,
          include: {
            submission: { select: { id: true, title: true, status: true } },
            uploadedBy: { select: { id: true, firstName: true, lastName: true } },
          },
          orderBy: { uploadedAt: 'desc' },
          skip: (input.page - 1) * input.limit,
          take: input.limit,
        }),
        ctx.prisma.asset.count({ where }),
      ])

      return { assets, total, page: input.page, limit: input.limit }
    }),

  // The file itself, or the PDF made from an EPS or SVG drawing.
  getDownloadUrl: protectedProcedure
    .input(z.object({ id: z.string().uuid(), which: z.enum(['original', 'pdf']) }))
    .mutation(async ({ ctx, input }) => {
      const asset = await ctx.prisma.asset.findFirst({
        where: { id: input.id, submission: { tenantId: ctx.user.tenantId } },
        include: { submission: { select: { authorId: true } } },
      })
      if (!asset) throw new TRPCError({ code: 'NOT_FOUND' })
      if (asset.submission.authorId !== ctx.user.id && !ASSET_EDITOR_ROLES.includes(ctx.user.role) && ctx.user.role !== 'TYPESETTER'
          && !(await coAuthorAccess(ctx.prisma, ctx.user, asset.submissionId)))
        throw new TRPCError({ code: 'FORBIDDEN' })
      const pdfKey = (asset.metadata as { vector?: { pdfKey?: string | null } } | null)?.vector?.pdfKey
      const key = input.which === 'pdf' ? pdfKey : asset.minioKey
      if (!key) throw new TRPCError({ code: 'NOT_FOUND', message: 'File not available' })
      const name = input.which === 'pdf' ? asset.filename.replace(/\.[^.]+$/, '') + '.pdf' : asset.filename
      const url = await ctx.minio.client.presignedGetObject(ctx.minio.bucket, key, 900, {
        'response-content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
      })
      return { url }
    }),

  // Record that permission for a borrowed figure is in hand (or undo that).
  clearPermission: protectedProcedure
    .input(z.object({ submissionId: z.string().uuid(), key: z.string().max(64), cleared: z.boolean(), note: z.string().max(500).optional() }))
    .mutation(async ({ ctx, input }) => {
      // The editorial office and production, and a rights and permissions
      // manager (X5) for their publisher's works.
      if (!isEditorialStaff(ctx.user.role) && !isProductionManager(ctx.user.role) && ctx.user.role !== 'RIGHTS_PERMISSIONS_MANAGER')
        throw new TRPCError({ code: 'FORBIDDEN' })
      const sub = await ctx.prisma.submission.findFirst({
        where: { id: input.submissionId, tenantId: ctx.user.tenantId, authorId: { not: ctx.user.id } },
        select: { id: true, status: true, permissionsReport: true },
      })
      if (!sub) throw new TRPCError({ code: 'NOT_FOUND' })
      const report = (sub.permissionsReport ?? {}) as { items?: Array<{ key: string; label: string; cleared?: object }> }
      const item = report.items?.find(i => i.key === input.key)
      if (!item) throw new TRPCError({ code: 'NOT_FOUND', message: 'This figure is no longer listed. Reload the page.' })
      const items = report.items!.map(({ cleared, ...i }) => i.key !== input.key ? { ...i, ...(cleared ? { cleared } : {}) }
        : { ...i, ...(input.cleared ? { cleared: { by: ctx.user.id, at: new Date().toISOString(), ...(input.note ? { note: input.note } : {}) } } : {}) })
      await ctx.prisma.submission.update({
        where: { id: sub.id },
        data: {
          permissionsReport: { ...report, items, status: items.some(i => !('cleared' in i)) ? 'warn' : 'pass' } as unknown as Prisma.InputJsonValue,
          workflowLogs: { create: {
            fromStatus: sub.status, toStatus: sub.status, performedBy: ctx.user.id,
            note: `Permission for ${item.label} ${input.cleared ? 'marked as cleared' : 'reopened'}`,
          } },
        },
      })
      return { success: true }
    }),

  // Delete asset (author/editor only)
  delete: protectedProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      const asset = await ctx.prisma.asset.findFirst({
        where: { id: input.id, submission: { tenantId: ctx.user.tenantId } },
      })
      if (!asset) throw new TRPCError({ code: 'NOT_FOUND' })

      // Only uploader or editors can delete
      if (asset.uploadedById !== ctx.user.id && !ASSET_EDITOR_ROLES.includes(ctx.user.role)) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Not authorized to delete this asset' })
      }

      await ctx.prisma.asset.delete({ where: { id: input.id } })

      return { success: true }
    }),
})
