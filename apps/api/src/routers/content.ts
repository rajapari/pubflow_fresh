// Content masters (X1): the article as JATS, the book as BITS. Production
// staff build the master (or it is built on arrival at typesetting), send
// back an edited Word or XML file as a new version, and generate PDF, EPUB
// and HTML from it. Old versions stay as they were.
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { TRPCError } from '@trpc/server'
import {
  QUEUES, MASTER_OUTPUTS, MASTER_OUTPUT_FORMATS, MASTER_KIND_LABELS, MASTER_EDIT_FORMATS,
  masterKindFor, mastersOpenAt, type MasterKind, type MasterEditFormat,
} from '@pubflow/types'
import type { PrismaClient } from '@pubflow/db'
import type { AuthUser } from '@pubflow/types'
import { router, protectedProcedure } from '../trpc/procedures.js'
import { checkManuscript, minioReader } from '../lib/file-inspect.js'
import { queueMasterBuild } from '../lib/content-master.js'

// The typesetting page's people: the role named after the stage included.
const PRODUCTION_ROLES = ['TYPESETTER', 'SECTION_EDITOR', 'EDITOR_IN_CHIEF', 'SUPER_ADMIN', 'PRODUCTION_EDITOR', 'VENDOR_MANAGER',
  'PUBLISHER_MANAGER', 'PROJECT_EDITOR']
const MAX_EDIT_BYTES = 100 * 1024 * 1024

type MasterRow = {
  id: string; version: number | null; kind: 'JATS' | 'BITS'; status: string; source: string
  isLatest: boolean; note: string | null; notes: string[]; errorMessage: string | null
  validation: { status: string; checks?: Array<{ level: string; code: string; message: string }>; error?: string } | null
  hasEditCopy: boolean; createdAt: Date; completedAt: Date | null; createdBy: string | null
}
type MasterOutput = { id: string; format: string; engine: string; status: string; masterVersion: number | null; createdAt: Date; errorMessage: string | null }

async function loadSubmission(ctx: { prisma: PrismaClient; user: AuthUser }, submissionId: string) {
  if (!PRODUCTION_ROLES.includes(ctx.user.role))
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Only production staff work on the content master' })
  const sub = await ctx.prisma.submission.findFirst({
    where: { id: submissionId, tenantId: ctx.user.tenantId },
    select: { id: true, tenantId: true, title: true, status: true, workflowKey: true },
  })
  if (!sub) throw new TRPCError({ code: 'NOT_FOUND' })
  return sub
}

function assertOpen(sub: { status: string; workflowKey: string }, kind: MasterKind | null): asserts kind is MasterKind {
  if (!kind) throw new TRPCError({ code: 'BAD_REQUEST', message: 'A multi-volume set has no text of its own: each volume has its master.' })
  if (sub.status === 'PUBLISHED')
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'This work is published, so its master and files can no longer change' })
  if (!mastersOpenAt(sub.workflowKey, sub.status))
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'The master is built once copyediting is done: from artwork or typesetting on.' })
}

const fileStem = (title: string) => title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'master'

export const contentRouter = router({
  list: protectedProcedure
    .input(z.object({ submissionId: z.string().uuid() }))
    .query(async ({ ctx, input }): Promise<{
      kind: MasterKind | null; kindLabel: string | null; open: boolean; published: boolean
      masters: MasterRow[]; outputs: MasterOutput[]
    }> => {
      const sub = await loadSubmission(ctx, input.submissionId)
      const kind = masterKindFor(sub.workflowKey)
      const rows = await ctx.prisma.contentMaster.findMany({
        where: { submissionId: sub.id },
        orderBy: [{ createdAt: 'desc' }],
        take: 30,
        include: { createdBy: { select: { firstName: true, lastName: true, email: true } } },
      })
      const outputs = await ctx.prisma.output.findMany({
        where: { submissionId: sub.id, masterId: { not: null } },
        orderBy: { createdAt: 'desc' }, take: 20,
        include: { master: { select: { version: true } } },
      })
      return {
        kind, kindLabel: kind ? MASTER_KIND_LABELS[kind] : null,
        open: !!kind && sub.status !== 'PUBLISHED' && mastersOpenAt(sub.workflowKey, sub.status),
        published: sub.status === 'PUBLISHED',
        masters: rows.map(r => ({
          id: r.id, version: r.version, kind: r.kind, status: r.status, source: r.source, isLatest: r.isLatest,
          note: r.note, notes: (r.notes ?? []) as string[], errorMessage: r.errorMessage,
          validation: r.validation as MasterRow['validation'], hasEditCopy: !!r.editKey,
          createdAt: r.createdAt, completedAt: r.completedAt,
          createdBy: r.createdBy ? [r.createdBy.firstName, r.createdBy.lastName].filter(Boolean).join(' ') || r.createdBy.email : null,
        })),
        outputs: outputs.map(o => ({
          id: o.id, format: o.format, engine: o.engine, status: o.status,
          masterVersion: o.master?.version ?? null, createdAt: o.createdAt, errorMessage: o.errorMessage,
        })),
      }
    }),

  /** Build (again) from the latest manuscript; a book of parts is assembled. */
  build: protectedProcedure
    .input(z.object({ submissionId: z.string().uuid(), generate: z.boolean().default(true) }))
    .mutation(async ({ ctx, input }) => {
      const sub = await loadSubmission(ctx, input.submissionId)
      const kind = masterKindFor(sub.workflowKey)
      assertOpen(sub, kind)
      const busy = await ctx.prisma.contentMaster.findFirst({ where: { submissionId: sub.id, status: { in: ['QUEUED', 'PROCESSING'] } }, select: { id: true } })
      if (busy) throw new TRPCError({ code: 'CONFLICT', message: 'A build is already under way' })
      const row = await queueMasterBuild(ctx.prisma, ctx.queues, sub.id, {
        action: 'build', createdById: ctx.user.id, generate: input.generate ? MASTER_OUTPUTS : [],
      })
      return { masterId: row.id }
    }),

  /** Make files from the latest master. */
  generate: protectedProcedure
    .input(z.object({ submissionId: z.string().uuid(), formats: z.array(z.enum(MASTER_OUTPUT_FORMATS)).min(1).max(5) }))
    .mutation(async ({ ctx, input }) => {
      const sub = await loadSubmission(ctx, input.submissionId)
      assertOpen(sub, masterKindFor(sub.workflowKey))
      const master = await ctx.prisma.contentMaster.findFirst({ where: { submissionId: sub.id, isLatest: true, status: 'COMPLETED' }, select: { id: true } })
      if (!master) throw new TRPCError({ code: 'BAD_REQUEST', message: 'Build the master first' })
      await ctx.queues[QUEUES.CONTENT].add('content-outputs', {
        type: 'CONTENT', submissionId: sub.id, masterId: master.id, action: 'outputs',
        generate: [...new Set(input.formats)], requestedById: ctx.user.id,
      })
      return { masterId: master.id }
    }),

  downloadUrl: protectedProcedure
    .input(z.object({ masterId: z.string().uuid(), as: z.enum(['xml', 'docx']) }))
    .query(async ({ ctx, input }): Promise<{ url: string }> => {
      const row = await ctx.prisma.contentMaster.findFirst({
        where: { id: input.masterId, submission: { tenantId: ctx.user.tenantId } },
        select: { submissionId: true, version: true, minioKey: true, editKey: true },
      })
      if (!row) throw new TRPCError({ code: 'NOT_FOUND' })
      const sub = await loadSubmission(ctx, row.submissionId)
      const key = input.as === 'xml' ? row.minioKey : row.editKey
      if (!key) throw new TRPCError({ code: 'NOT_FOUND', message: input.as === 'docx' ? 'This version has no editing copy' : 'This version was not built' })
      const name = `${fileStem(sub.title)}-v${row.version}${input.as === 'xml' ? '.xml' : '-edit.docx'}`
      const url = await ctx.minio.client.presignedGetObject(ctx.minio.bucket, key, 900, {
        'response-content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
      })
      return { url }
    }),

  /** Where to put an edited Word or XML file before sending it back. */
  editUploadUrl: protectedProcedure
    .input(z.object({ submissionId: z.string().uuid(), filename: z.string().min(1).max(255) }))
    .mutation(async ({ ctx, input }) => {
      const sub = await loadSubmission(ctx, input.submissionId)
      const kind = masterKindFor(sub.workflowKey)
      assertOpen(sub, kind)
      if (kind === 'assembled') throw new TRPCError({ code: 'BAD_REQUEST', message: 'Edit the chapter or entry itself, then assemble the book again.' })
      const name = input.filename.split(/[\\/]/).pop()!
      const ext = name.split('.').pop()?.toLowerCase() ?? ''
      if (!(MASTER_EDIT_FORMATS as readonly string[]).includes(ext))
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Send the edit back as Word (.docx), ODT or the master XML (.xml).' })
      const key = `${sub.tenantId}/${sub.id}/content-edit/${randomUUID()}.${ext}`
      return { uploadUrl: await ctx.minio.getPresignedUrl(key), minioKey: key }
    }),

  /** An earlier master back as the newest (W2): built again from its XML,
   *  so it is validated and its outputs regenerated. Nothing is lost: the
   *  versions in between stay in the history. */
  restore: protectedProcedure
    .input(z.object({ masterId: z.string().uuid(), generate: z.boolean().default(true) }))
    .mutation(async ({ ctx, input }) => {
      const old = await ctx.prisma.contentMaster.findFirst({
        where: { id: input.masterId, submission: { tenantId: ctx.user.tenantId } },
        select: { id: true, submissionId: true, version: true, status: true, minioKey: true, isLatest: true },
      })
      if (!old) throw new TRPCError({ code: 'NOT_FOUND' })
      const sub = await loadSubmission(ctx, old.submissionId)
      const kind = masterKindFor(sub.workflowKey)
      assertOpen(sub, kind)
      if (old.status !== 'COMPLETED' || !old.minioKey) throw new TRPCError({ code: 'BAD_REQUEST', message: 'Only a finished master can be restored.' })
      if (old.isLatest) throw new TRPCError({ code: 'BAD_REQUEST', message: 'This is already the master in use.' })
      const busy = await ctx.prisma.contentMaster.findFirst({ where: { submissionId: sub.id, status: { in: ['QUEUED', 'PROCESSING'] } }, select: { id: true } })
      if (busy) throw new TRPCError({ code: 'CONFLICT', message: 'A build is already under way; restore when it has finished' })
      const row = await queueMasterBuild(ctx.prisma, ctx.queues, sub.id, {
        action: 'edit', editMinioKey: old.minioKey, editFormat: 'xml', createdById: ctx.user.id,
        note: `Restored version ${old.version ?? ''}`.trim(), generate: input.generate ? MASTER_OUTPUTS : [],
      })
      return { masterId: row.id }
    }),

  /** The edited file becomes the next version. */
  submitEdit: protectedProcedure
    .input(z.object({
      submissionId: z.string().uuid(), minioKey: z.string().min(1).max(1000),
      note: z.string().trim().max(1000).optional(), generate: z.boolean().default(true),
    }))
    .mutation(async ({ ctx, input }) => {
      const sub = await loadSubmission(ctx, input.submissionId)
      const kind = masterKindFor(sub.workflowKey)
      assertOpen(sub, kind)
      if (kind === 'assembled') throw new TRPCError({ code: 'BAD_REQUEST', message: 'Edit the chapter or entry itself, then assemble the book again.' })
      // The key comes from the client: only one editUploadUrl could have issued.
      if (!input.minioKey.startsWith(`${sub.tenantId}/${sub.id}/content-edit/`) || input.minioKey.includes('..'))
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Invalid upload: please upload the file again.' })
      const ext = input.minioKey.split('.').pop()?.toLowerCase() as MasterEditFormat
      if (!(MASTER_EDIT_FORMATS as readonly string[]).includes(ext))
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Send the edit back as Word (.docx), ODT or the master XML (.xml).' })
      let size: number
      try { size = (await ctx.minio.statObject(input.minioKey)).size } catch {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'The edited file is missing from storage. Please upload it again.' })
      }
      // A refused file is removed: the folder holds only fresh uploads.
      const refuse = async (message: string): Promise<never> => {
        await ctx.minio.client.removeObject(ctx.minio.bucket, input.minioKey).catch(() => {})
        throw new TRPCError({ code: 'BAD_REQUEST', message })
      }
      if (size === 0 || size > MAX_EDIT_BYTES) await refuse(size ? 'The file is larger than 100 MB.' : 'The file is empty.')
      const reader = minioReader(ctx.minio.client, ctx.minio.bucket, input.minioKey, size)
      if (ext === 'xml') {
        const head = (await reader.read(0, Math.min(size, 512))).toString('utf-8').replace(/^﻿/, '').trimStart()
        if (!head.startsWith('<')) await refuse('That file is not XML.')
      } else {
        const verdict = await checkManuscript(reader, ext)
        if (!verdict.ok) await refuse(verdict.message)
      }
      const busy = await ctx.prisma.contentMaster.findFirst({ where: { submissionId: sub.id, status: { in: ['QUEUED', 'PROCESSING'] } }, select: { id: true } })
      if (busy) throw new TRPCError({ code: 'CONFLICT', message: 'A build is already under way; send the edit when it has finished' })
      const row = await queueMasterBuild(ctx.prisma, ctx.queues, sub.id, {
        action: 'edit', editMinioKey: input.minioKey, editFormat: ext, createdById: ctx.user.id,
        note: input.note || null, generate: input.generate ? MASTER_OUTPUTS : [],
      })
      return { masterId: row.id }
    }),
})
