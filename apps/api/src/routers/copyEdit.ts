import { z } from 'zod'
import { TRPCError } from '@trpc/server'
import { assertAssignable } from '../lib/access-scope.js'
import { router, protectedProcedure, productionProcedure } from '../trpc/procedures.js'
import { QUEUES, workflowFor } from '@pubflow/types'
import { MinioStorage } from '../plugins/minio.js'
import { checkManuscript, minioReader, type ManuscriptKind } from '../lib/file-inspect.js'
import { dispatchCopyEditStyleBot, dispatchStageBots } from '../lib/bot-dispatch.js'
import { defaultStyleProfile } from '../lib/production-scope.js'
import { productionApprovers } from '../lib/file-service.js'

// A book's project editor and the publisher manager (X5) run copyediting
// for the works they are assigned to.
const COPY_EDITOR_ROLES = ['EDITOR_IN_CHIEF', 'SECTION_EDITOR', 'COPY_EDITOR', 'PRODUCTION_EDITOR', 'VENDOR_MANAGER', 'PUBLISHER_MANAGER', 'PROJECT_EDITOR'] as const

// The approved file becomes the manuscript that gets typeset, so only formats
// typesetting can read are accepted (it can't use .doc, .rtf or PDF).
const EDITED_TYPES: Record<string, { format: 'DOCX' | 'ODT' | 'LATEX' | 'MARKDOWN' | 'ZIP'; kind: ManuscriptKind; mime: string }> = {
  docx:     { format: 'DOCX', kind: 'docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
  odt:      { format: 'ODT', kind: 'odt', mime: 'application/vnd.oasis.opendocument.text' },
  tex:      { format: 'LATEX', kind: 'latex', mime: 'application/x-tex' },
  latex:    { format: 'LATEX', kind: 'latex', mime: 'application/x-tex' },
  ltx:      { format: 'LATEX', kind: 'latex', mime: 'application/x-tex' },
  md:       { format: 'MARKDOWN', kind: 'markdown', mime: 'text/markdown' },
  markdown: { format: 'MARKDOWN', kind: 'markdown', mime: 'text/markdown' },
  txt:      { format: 'MARKDOWN', kind: 'markdown', mime: 'text/plain' },
  zip:      { format: 'ZIP', kind: 'zip', mime: 'application/zip' },
  '7z':     { format: 'ZIP', kind: '7z', mime: 'application/x-7z-compressed' },
}

/** Checks the copy editor's file really is a manuscript typesetting can use. */
async function inspectEditedFile(minio: MinioStorage, key: string) {
  const ext = key.split('.').pop()?.toLowerCase() ?? ''
  const type = EDITED_TYPES[ext]
  if (!type)
    throw new TRPCError({ code: 'BAD_REQUEST', message: `The edited manuscript can't be typeset from a .${ext} file. Save it as .docx (or .odt, .tex, .md, .zip) and upload it again.` })
  let size: number
  try {
    size = (await minio.client.statObject(minio.bucket, key)).size
  } catch {
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'The edited file is missing from storage. Please upload it again.' })
  }
  const verdict = await checkManuscript(minioReader(minio.client, minio.bucket, key, size), type.kind)
  if (!verdict.ok) throw new TRPCError({ code: 'BAD_REQUEST', message: verdict.message })
  return { ...type, ext }
}

/** The manuscript the copy editor worked from. Approval adds the edited file
 *  as a newer version (uploadedAt = approvedAt), which is not the original. */
const originalManuscript = (ce: { submissionId: string; approvedAt: Date | null }) => ({
  where: ce.approvedAt
    ? { submissionId: ce.submissionId, uploadedAt: { lt: ce.approvedAt } }
    : { submissionId: ce.submissionId, isLatest: true },
  orderBy: { version: 'desc' as const },
})

export const copyEditRouter = router({

  assign: productionProcedure
    .input(z.object({
      submissionId: z.string().uuid(),
      editorId:     z.string().uuid(),
      notes:        z.string().optional(),
      // OBS-10: when the edit is due back. A day, not a time.
      dueDate:      z.coerce.date().optional(),
    }))
    .mutation(async ({ ctx, input }) => {
      const { user, prisma, queues } = ctx

      const sub = await prisma.submission.findFirst({
        where: { id: input.submissionId, tenantId: user.tenantId },
        include: { author: true },
      })
      if (!sub) throw new TRPCError({ code: 'NOT_FOUND' })
      // The workflow says which stage copyediting starts from (a journal
      // article's ACCEPTED, a book's MANUSCRIPT_DELIVERY…).
      const startsFrom = workflowFor(sub.workflowKey).transitions
        .filter(t => t.to === 'COPY_EDITING' && t.action === 'assign-copyeditor').map(t => t.from as string)
      if (sub.status !== 'COPY_EDITING' && !startsFrom.includes(sub.status))
        throw new TRPCError({ code: 'BAD_REQUEST', message: `Submission must be ${[...startsFrom, 'COPY_EDITING'].join(' or ')}` })

      const copyEditor = await prisma.user.findFirst({
        where: { id: input.editorId, tenantId: user.tenantId, role: 'COPY_EDITOR' },
      })
      if (!copyEditor) throw new TRPCError({ code: 'NOT_FOUND', message: 'Copy editor not found' })
      await assertAssignable(prisma, copyEditor, sub.publicationId, user.vendorId)
      // A date field sends midnight UTC; a day of slack lets "today" through
      // in every time zone (as for reviewers).
      if (input.dueDate && input.dueDate.getTime() < new Date(new Date().toISOString().slice(0, 10)).getTime() - 86_400_000)
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'The due date is in the past. Choose today or a later date.' })

      const copyEdit = await prisma.copyEdit.create({
        data: {
          submissionId: input.submissionId,
          editorId:     input.editorId,
          editorNotes:  input.notes,
          dueDate:      input.dueDate ?? null,
        },
        include: {
          editor:     { select: { id: true, firstName: true, lastName: true, email: true } },
          submission: { select: { id: true, title: true, status: true } },
        },
      })

      // Copyediting starts with the first copy editor.
      if (sub.status !== 'COPY_EDITING') {
        await prisma.submission.update({
          where: { id: input.submissionId },
          data: {
            status: 'COPY_EDITING',
            workflowLogs: { create: {
              fromStatus: sub.status,
              toStatus: 'COPY_EDITING',
              performedBy: user.id,
              note: `Copy editor assigned: ${copyEditor.email}`,
            }},
          },
        })
      }

      await queues[QUEUES.NOTIFICATION].add('copy-edit-assigned', {
        type: 'NOTIFICATION',
        to: [copyEditor.email],
        template: 'COPY_EDIT_ASSIGNED',
        data: {
          submissionId: input.submissionId, title: sub.title, copyEditId: copyEdit.id,
          ...(input.dueDate ? { dueDate: input.dueDate.toISOString() } : {}),
        },
      })

      // Auto-run the style-manual bot so the copyeditor starts with a report.
      await dispatchCopyEditStyleBot(prisma, queues, {
        copyEditId:    copyEdit.id,
        submissionId:  input.submissionId,
        tenantId:      user.tenantId,
        publicationId: sub.publicationId,
      })

      return copyEdit
    }),

  list: protectedProcedure
    .input(z.object({
      page:  z.number().min(1).default(1),
      limit: z.number().min(1).max(100).default(20),
    }))
    .query(async ({ ctx, input }) => {
      const { user, prisma } = ctx
      if (!COPY_EDITOR_ROLES.includes(user.role as typeof COPY_EDITOR_ROLES[number])) {
        throw new TRPCError({ code: 'FORBIDDEN' })
      }

      const where =
        user.role === 'COPY_EDITOR'
          ? { editorId: user.id }
          : { submission: { tenantId: user.tenantId } }

      const [copyEdits, total] = await Promise.all([
        prisma.copyEdit.findMany({
          where,
          include: {
            editor:     { select: { id: true, firstName: true, lastName: true, email: true } },
            submission: {
              select: {
                id: true, title: true, status: true,
                publication: { select: { id: true, title: true } },
                author: { select: { id: true, firstName: true, lastName: true } },
              },
            },
          },
          orderBy: { createdAt: 'desc' },
          skip:  (input.page - 1) * input.limit,
          take:  input.limit,
        }),
        prisma.copyEdit.count({ where }),
      ])

      return { copyEdits, total, page: input.page, limit: input.limit }
    }),

  listForSubmission: protectedProcedure
    .input(z.object({ submissionId: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      const { user, prisma } = ctx
      const sub = await prisma.submission.findFirst({
        where: { id: input.submissionId, tenantId: user.tenantId },
      })
      if (!sub) throw new TRPCError({ code: 'NOT_FOUND' })

      return prisma.copyEdit.findMany({
        where: { submissionId: input.submissionId },
        include: {
          editor: { select: { id: true, firstName: true, lastName: true, email: true } },
        },
        orderBy: { createdAt: 'desc' },
      })
    }),

  byId: protectedProcedure
    .input(z.object({ id: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      const { user, prisma } = ctx
      const ce = await prisma.copyEdit.findUnique({
        where: { id: input.id },
        include: {
          editor:     { select: { id: true, firstName: true, lastName: true, email: true } },
          submission: {
            include: {
              manuscripts: { where: { isLatest: true }, take: 1 },
              publication: { select: { id: true, title: true } },
              author:      { select: { id: true, firstName: true, lastName: true, email: true } },
            },
          },
        },
      })
      if (!ce) throw new TRPCError({ code: 'NOT_FOUND' })
      if (ce.submission.tenantId !== user.tenantId) throw new TRPCError({ code: 'FORBIDDEN' })
      if (user.role === 'COPY_EDITOR' && ce.editorId !== user.id) throw new TRPCError({ code: 'FORBIDDEN' })

      const original = ce.approvedAt ? await prisma.manuscript.findFirst(originalManuscript(ce)) : null
      return original ? { ...ce, submission: { ...ce.submission, manuscripts: [original] } } : ce
    }),

  start: protectedProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      const { user, prisma } = ctx
      const ce = await prisma.copyEdit.findUnique({ where: { id: input.id } })
      if (!ce) throw new TRPCError({ code: 'NOT_FOUND' })
      if (ce.editorId !== user.id) throw new TRPCError({ code: 'FORBIDDEN' })
      if (ce.status !== 'ASSIGNED')
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Copy edit must be ASSIGNED to start' })

      return prisma.copyEdit.update({
        where: { id: input.id },
        data: { status: 'IN_PROGRESS' },
      })
    }),

  getUploadUrl: protectedProcedure
    .input(z.object({
      id:       z.string().uuid(),
      filename: z.string(),
      mimeType: z.string(),
      size:     z.number(),
    }))
    .mutation(async ({ ctx, input }) => {
      const { user, prisma, minio } = ctx
      const ce = await prisma.copyEdit.findUnique({
        where: { id: input.id },
        include: { submission: { select: { tenantId: true } } },
      })
      if (!ce) throw new TRPCError({ code: 'NOT_FOUND' })
      if (ce.editorId !== user.id) throw new TRPCError({ code: 'FORBIDDEN' })
      if (!['IN_PROGRESS', 'REVISION_REQUESTED'].includes(ce.status))
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Must be IN_PROGRESS or REVISION_REQUESTED' })

      const key = MinioStorage.buildKey(
        ce.submission.tenantId,
        ce.submissionId,
        `copy-edit/${ce.id}/${input.filename}`,
      )
      const uploadUrl = await minio.getPresignedUrl(key)
      return { uploadUrl, minioKey: key }
    }),

  // Presigned download URL for either the original manuscript or the
  // copyeditor's submitted file — mirrors proofReview.getDownloadUrl /
  // submission.getManuscriptDownloadUrl. The dashboard previously linked
  // straight to a nonexistent /api/download route.
  getDownloadUrl: protectedProcedure
    .input(z.object({ id: z.string().uuid(), which: z.enum(['original', 'edited']) }))
    .query(async ({ ctx, input }) => {
      const { user, prisma, minio } = ctx
      const ce = await prisma.copyEdit.findUnique({
        where: { id: input.id },
        include: { submission: true },
      })
      if (!ce) throw new TRPCError({ code: 'NOT_FOUND' })
      if (ce.submission.tenantId !== user.tenantId) throw new TRPCError({ code: 'FORBIDDEN' })
      const allowed = ce.submission.authorId === user.id
        || ce.editorId === user.id
        || COPY_EDITOR_ROLES.includes(user.role as typeof COPY_EDITOR_ROLES[number])
      if (!allowed) throw new TRPCError({ code: 'FORBIDDEN' })

      const key = input.which === 'edited'
        ? ce.editedKey
        : (await prisma.manuscript.findFirst(originalManuscript(ce)))?.minioKey
      if (!key) throw new TRPCError({ code: 'NOT_FOUND', message: 'File not available' })

      // Download under the name the copy editor uploaded, not the storage
      // name; always as a download (W20), never opened as a web page.
      const name = (input.which === 'edited' ? ce.editedFilename : null) ?? key.split('/').pop() ?? 'manuscript'
      const url = await minio.client.presignedGetObject(minio.bucket, key, 900, {
        'response-content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
        'response-content-type': 'application/octet-stream',
      })
      return { url }
    }),

  submitEdited: protectedProcedure
    .input(z.object({
      id:       z.string().uuid(),
      // Left out: hand in the version the copy editor saved in the online
      // editor, instead of uploading a file.
      minioKey: z.string().optional(),
      filename: z.string().max(255).optional(),
      comments: z.string().optional(),
    }))
    .mutation(async ({ ctx, input }) => {
      const { user, prisma, minio, queues } = ctx
      const ce = await prisma.copyEdit.findUnique({
        where: { id: input.id },
        include: { submission: { select: { tenantId: true, title: true, publicationId: true } } },
      })
      if (!ce) throw new TRPCError({ code: 'NOT_FOUND' })
      if (ce.editorId !== user.id) throw new TRPCError({ code: 'FORBIDDEN' })
      if (!['IN_PROGRESS', 'REVISION_REQUESTED'].includes(ce.status))
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Cannot submit from current status' })
      let editedKey: string
      let editedFilename: string | null
      if (input.minioKey) {
        // The key comes from the client — it must be one getUploadUrl could
        // have issued for this submission, not any object in the bucket.
        if (!input.minioKey.startsWith(`${ce.submission.tenantId}/${ce.submissionId}/`))
          throw new TRPCError({ code: 'BAD_REQUEST', message: 'Invalid upload — please upload the file again.' })
        editedKey = input.minioKey
        editedFilename = input.filename?.split(/[\\/]/).pop() || null
      } else {
        // Edits saved in the online editor are already the latest version.
        const saved = await prisma.manuscript.findFirst({
          where: { submissionId: ce.submissionId, isLatest: true, uploadedById: user.id, uploadedAt: { gte: ce.assignedAt } },
        })
        if (!saved) throw new TRPCError({ code: 'BAD_REQUEST', message: 'Upload the edited manuscript, or save your edits in the online editor first.' })
        editedKey = saved.minioKey
        editedFilename = `manuscript v${saved.version}.${saved.minioKey.split('.').pop()}`
      }
      await inspectEditedFile(minio, editedKey)

      const updated = await prisma.copyEdit.update({
        where: { id: input.id },
        data: {
          status:      'SUBMITTED',
          editedKey,
          editedFilename,
          comments:    input.comments,
          submittedAt: new Date(),
        },
      })

      // OBS-14: the people who approve the edit hear that it is waiting.
      // A vendor's copy editor's own managers too, who can approve it.
      const approvers = await productionApprovers(prisma, { tenantId: user.tenantId, publicationId: ce.submission.publicationId }, user.id)
      const vendorManagers = user.vendorId ? await prisma.user.findMany({
        where: { tenantId: user.tenantId, vendorId: user.vendorId, role: 'VENDOR_MANAGER', status: 'ACTIVE' },
        select: { email: true },
      }) : []
      const to = [...new Set([...approvers, ...vendorManagers].map(p => p.email))]
      if (to.length) {
        await queues[QUEUES.NOTIFICATION].add('copyedit-submitted', {
          type: 'NOTIFICATION', to, template: 'COPYEDIT_SUBMITTED',
          data: {
            submissionId: ce.submissionId, title: ce.submission.title,
            copyEditorName: [user.firstName, user.lastName].filter(Boolean).join(' ') || user.email,
            comments: input.comments?.trim() || '',
          },
        })
      }
      return updated
    }),

  // Run the automated style-manual bot (APA/Chicago/AMA/… or in-house) over
  // the manuscript. Results land in CopyEdit.botReport for the copyeditor to
  // review — suggestions are never auto-applied.
  runStyleBot: protectedProcedure
    .input(z.object({
      id:             z.string().uuid(),
      styleProfileId: z.string().uuid().optional(),
      styleManual:    z.enum(['INHOUSE','APA7','CHICAGO17','AMA11','MLA9','VANCOUVER','IEEE','CSE','HARVARD']).optional(),
      applyAi:        z.boolean().default(true),
    }))
    .mutation(async ({ ctx, input }) => {
      const { user, prisma, queues } = ctx
      const ce = await prisma.copyEdit.findUnique({
        where: { id: input.id },
        include: {
          submission: {
            include: {
              manuscripts: { where: { isLatest: true }, take: 1 },
              publication: { select: { id: true } },
            },
          },
        },
      })
      if (!ce) throw new TRPCError({ code: 'NOT_FOUND' })
      if (ce.submission.tenantId !== user.tenantId) throw new TRPCError({ code: 'FORBIDDEN' })
      if (ce.editorId !== user.id && !COPY_EDITOR_ROLES.includes(user.role as typeof COPY_EDITOR_ROLES[number]))
        throw new TRPCError({ code: 'FORBIDDEN' })

      // Prefer the copyeditor's edited file; fall back to the latest manuscript.
      const manuscript = ce.submission.manuscripts[0]
      const inputMinioKey = ce.editedKey ?? manuscript?.minioKey
      if (!inputMinioKey)
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'No manuscript file to analyze' })

      const FORMAT_MAP: Record<string, 'docx'|'markdown'|'latex'|'odt'> = {
        DOCX: 'docx', LATEX: 'latex', MARKDOWN: 'markdown', ODT: 'odt',
      }
      const inputFormat = FORMAT_MAP[manuscript?.format ?? 'DOCX']
      if (!inputFormat)
        throw new TRPCError({ code: 'BAD_REQUEST', message: `Unsupported manuscript format: ${manuscript?.format}` })

      // Resolve default style profile: explicit input > publication default > tenant default.
      let styleProfileId = input.styleProfileId
      if (!styleProfileId && !input.styleManual) {
        const profile = await defaultStyleProfile(prisma, user.tenantId, ce.submission.publication.id)
        styleProfileId = profile?.id
      }

      await queues[QUEUES.COPYEDIT].add('style-bot', {
        type: 'COPYEDIT',
        submissionId: ce.submissionId,
        copyEditId: ce.id,
        inputMinioKey,
        inputFormat,
        styleProfileId,
        styleManual: input.styleManual ?? 'INHOUSE',
        cslStyle: 'apa',
        houseRules: [],
        applyAi: input.applyAi,
      })

      return { queued: true }
    }),

  // Set the reference list in the journal's style, from the copy editor's
  // file if there is one.
  styleReferences: protectedProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      const { user, prisma, queues } = ctx
      const ce = await prisma.copyEdit.findUnique({
        where: { id: input.id },
        include: { submission: { select: { tenantId: true, publicationId: true, manuscripts: { where: { isLatest: true }, take: 1 } } } },
      })
      if (!ce) throw new TRPCError({ code: 'NOT_FOUND' })
      if (ce.submission.tenantId !== user.tenantId) throw new TRPCError({ code: 'FORBIDDEN' })
      if (ce.editorId !== user.id && (user.role === 'COPY_EDITOR' || !COPY_EDITOR_ROLES.includes(user.role as typeof COPY_EDITOR_ROLES[number])))
        throw new TRPCError({ code: 'FORBIDDEN' })
      const manuscript = ce.submission.manuscripts[0]
      const minioKey = ce.editedKey ?? manuscript?.minioKey
      const format = ce.editedKey
        ? EDITED_TYPES[ce.editedKey.split('.').pop()?.toLowerCase() ?? '']?.format
        : manuscript?.format
      if (!minioKey || !format || !['DOCX', 'ODT', 'LATEX', 'MARKDOWN'].includes(format))
        throw new TRPCError({ code: 'BAD_REQUEST', message: "The references can't be read from this kind of file" })
      const profile = await defaultStyleProfile(prisma, user.tenantId, ce.submission.publicationId)
      await queues[QUEUES.COPYEDIT].add('reference-style', {
        type: 'REFERENCE_STYLE', submissionId: ce.submissionId, copyEditId: ce.id,
        inputMinioKey: minioKey, inputFormat: format.toLowerCase(), cslStyle: profile?.cslStyle ?? 'apa',
      })
      return { queued: true }
    }),

  approve: productionProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      const { user, prisma, queues, minio } = ctx
      const ce = await prisma.copyEdit.findUnique({
        where: { id: input.id },
        include: { submission: true },
      })
      if (!ce) throw new TRPCError({ code: 'NOT_FOUND' })
      if (ce.submission.tenantId !== user.tenantId) throw new TRPCError({ code: 'FORBIDDEN' })
      if (ce.status !== 'SUBMITTED')
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Copy edit must be SUBMITTED to approve' })

      if (ce.submission.status !== 'COPY_EDITING')
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'This paper is no longer in copy editing' })
      if (!ce.editedKey)
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'No edited file was submitted. Request a revision instead.' })
      // Questions sent to the author must be answered first: their answers
      // can change the text being approved.
      const waiting = await prisma.authorQuery.count({ where: { submissionId: ce.submissionId, status: 'OPEN' } })
      if (waiting)
        throw new TRPCError({ code: 'BAD_REQUEST', message: `The author has not answered ${waiting === 1 ? 'a question' : `${waiting} questions`} yet. Wait for the answers, or mark the questions resolved, before approving.` })

      // The edited file becomes the paper's new manuscript version: artwork,
      // typesetting and everything after always work from the latest version.
      // Without this they kept using the author's original.
      const file = await inspectEditedFile(minio, ce.editedKey)
      // OBS-33: an edit saved in the online editor is already the latest
      // manuscript version; approving it used to add an identical copy. Every
      // later save is a new version (W2), so that version stays as approved.
      const current = await prisma.manuscript.findFirst({
        where: { submissionId: ce.submissionId, isLatest: true }, select: { minioKey: true, version: true },
      })
      const alreadyLatest = current?.minioKey === ce.editedKey
      // Otherwise a separate copy of the uploaded file becomes the new version.
      const newKey = alreadyLatest ? null : MinioStorage.siblingKey(ce.editedKey, `copyedited.${file.ext}`)
      const buffer = newKey ? await minio.download(ce.editedKey) : null
      if (newKey && buffer) await minio.putObject(newKey, buffer, file.mime)

      const now = new Date()
      let version: number
      try {
        version = await prisma.$transaction(async (tx) => {
          // Same lock as the correction bot: one new version at a time.
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${ce.submissionId}))`

          // Re-checked inside the transaction: a double click, or a second
          // copy edit on the same paper, must not approve twice.
          const claimed = await tx.copyEdit.updateMany({
            where: { id: ce.id, status: 'SUBMITTED', editedKey: ce.editedKey },
            data:  { status: 'APPROVED', approvedAt: now },
          })
          const moved = await tx.submission.updateMany({
            where: { id: ce.submissionId, status: 'COPY_EDITING' },
            data:  { status: 'ARTWORK_PROCESSING' },
          })
          if (claimed.count !== 1 || moved.count !== 1)
            throw new TRPCError({ code: 'CONFLICT', message: 'This copy edit has just changed. Reload and try again.' })

          if (!newKey || !buffer) {
            await tx.workflowLog.create({
              data: {
                submissionId: ce.submissionId, fromStatus: 'COPY_EDITING', toStatus: 'ARTWORK_PROCESSING', performedBy: user.id,
                note: `Copy edit approved: manuscript v${current!.version}, as saved in the editor`,
              },
            })
            return current!.version
          }
          const { _max } = await tx.manuscript.aggregate({
            where: { submissionId: ce.submissionId }, _max: { version: true },
          })
          const next = (_max.version ?? 0) + 1
          await tx.manuscript.updateMany({
            where: { submissionId: ce.submissionId, isLatest: true },
            data:  { isLatest: false },
          })
          await tx.manuscript.create({
            data: {
              submissionId:  ce.submissionId,
              format:        file.format,
              minioPath:     `s3://${minio.bucket}/${newKey}`,
              minioKey:      newKey,
              fileSizeBytes: buffer.length,
              version:       next,
              isLatest:      true,
              uploadedAt:    now,
              source: 'copyedit', stage: 'COPY_EDITING', uploadedById: user.id, savedByRole: user.role,
            },
          })
          await tx.workflowLog.create({
            data: {
              submissionId: ce.submissionId,
              fromStatus:   'COPY_EDITING',
              toStatus:     'ARTWORK_PROCESSING',
              performedBy:  user.id,
              note:         `Copy edit approved as manuscript v${next}`,
            },
          })
          return next
        })
      } catch (err) {
        if (newKey) await minio.delete(newKey).catch(() => {})
        throw err
      }

      // Orchestrator contract: every transition-performing mutation dispatches
      // stage bots for the target status (was missing here — gap fix; this
      // transition used to silently skip Image QA, the alt-text bot, and the
      // ARTWORK_EDITOR notification that bot-dispatch.ts wires to ARTWORK_PROCESSING).
      await dispatchStageBots(prisma, queues, ce.submissionId, 'ARTWORK_PROCESSING')

      return { success: true, version }
    }),

  requestRevision: productionProcedure
    .input(z.object({
      id:    z.string().uuid(),
      notes: z.string().optional(),
    }))
    .mutation(async ({ ctx, input }) => {
      const { user, prisma } = ctx
      const ce = await prisma.copyEdit.findUnique({
        where: { id: input.id },
        include: { submission: true },
      })
      if (!ce) throw new TRPCError({ code: 'NOT_FOUND' })
      if (ce.submission.tenantId !== user.tenantId) throw new TRPCError({ code: 'FORBIDDEN' })
      if (ce.status !== 'SUBMITTED')
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Copy edit must be SUBMITTED to request revision' })

      return prisma.copyEdit.update({
        where: { id: input.id },
        data: {
          status:      'REVISION_REQUESTED',
          editorNotes: input.notes,
        },
      })
    }),
})
