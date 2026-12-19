// The workspace shell (W1): each person's tasks, by their role and the
// stage each work is at, and the files of a work opened in the editor
// registered for their kind and format (packages/types/src/editors.ts).
//
// What a person may do with a file is the permission matrix's (W19,
// lib/work-access.ts). The shell lists the files they have something to do
// with (comment, suggest or edit), plus the manuscript and the work's
// details to read for context; reading the other files stays where it was
// (production staff see outputs on their pages, for instance), so the shell
// never shows anyone more than before.
import { z } from 'zod'
import { TRPCError } from '@trpc/server'
import {
  FILE_KINDS, atLeast, browserLevel, editorFor,
  type Access, type FileKind, type StageRow,
} from '@pubflow/types'
import { router, protectedProcedure } from '../trpc/procedures.js'
import { workAccess, type WorkAccess } from '../lib/work-access.js'

/** Read in the shell for context; other files only when there is work to do on them. */
const CONTEXT_FILES: readonly FileKind[] = ['manuscript', 'metadata']
export const listedInShell = (file: FileKind, access: Access): boolean =>
  access !== 'none' && (atLeast(access, 'comment') || CONTEXT_FILES.includes(file))

const CLOSED = ['REJECTED', 'WITHDRAWN'] as const
const ACTIVE_REVIEW = ['INVITED', 'ACCEPTED', 'IN_PROGRESS', 'OVERDUE'] as const
const ACTIVE_PROOF = ['OPEN', 'IN_PROGRESS'] as const
const ACTIVE_COPYEDIT = ['ASSIGNED', 'IN_PROGRESS', 'REVISION_REQUESTED'] as const

export type Assignment = { type: 'review' | 'proof' | 'copyedit'; id: string; status: string; href: string }
export type ShellFile = {
  file: FileKind; access: Access; editor: string; editorLabel: string
  /** What the editor lets them do in the browser now. */
  inBrowser: Access; fullEditor: string | null
  /** How many there are (versions of the manuscript count as one). */
  count: number
}
export type Task = {
  submissionId: string; title: string; status: string; workflowKey: string | null
  publication: string | null; flow: WorkAccess['flow']; rows: readonly StageRow[]
  files: ShellFile[]; assignments: Assignment[]; updatedAt: Date
}

function shellFiles(acc: WorkAccess, format: string | null, counts: Partial<Record<FileKind, number>>): ShellFile[] {
  return FILE_KINDS.filter(file => listedInShell(file, acc.files[file])).map(file => {
    const plugin = editorFor(file, file === 'manuscript' ? format : null)
    return {
      file, access: acc.files[file], editor: plugin.id, editorLabel: plugin.label,
      inBrowser: browserLevel(acc.files[file], plugin), fullEditor: plugin.fullEditor ?? null,
      count: file === 'metadata' ? 1 : counts[file] ?? 0,
    }
  })
}

const workSelect = {
  id: true, title: true, status: true, workflowKey: true, authorId: true, updatedAt: true, publicationId: true,
  publication: { select: { title: true, publisherId: true } },
} as const

async function fileCounts(prisma: any, ids: string[]): Promise<Map<string, { format: string | null; counts: Partial<Record<FileKind, number>> }>> {
  const [manuscripts, masters, assets, outputs] = await Promise.all([
    prisma.manuscript.findMany({ where: { submissionId: { in: ids }, isLatest: true }, select: { submissionId: true, format: true } }),
    prisma.contentMaster.groupBy({ by: ['submissionId'], where: { submissionId: { in: ids } }, _count: { _all: true } }),
    prisma.asset.groupBy({ by: ['submissionId', 'assetType'], where: { submissionId: { in: ids } }, _count: { _all: true } }),
    prisma.output.groupBy({ by: ['submissionId', 'format'], where: { submissionId: { in: ids }, format: { in: ['PDF_PRINT', 'PDF_WEB', 'EPUB'] } }, _count: { _all: true } }),
  ])
  const out = new Map<string, { format: string | null; counts: Partial<Record<FileKind, number>> }>()
  const at = (id: string) => { if (!out.has(id)) out.set(id, { format: null, counts: {} }); return out.get(id)! }
  const add = (id: string, file: FileKind, n: number) => { const c = at(id).counts; c[file] = (c[file] ?? 0) + n }
  for (const m of manuscripts) { at(m.submissionId).format = m.format; add(m.submissionId, 'manuscript', 1) }
  for (const m of masters) add(m.submissionId, 'master', m._count._all)
  for (const a of assets) add(a.submissionId, a.assetType === 'COVER' ? 'cover' : 'artwork', a._count._all)
  for (const o of outputs) add(o.submissionId, o.format === 'EPUB' ? 'epub' : 'proof', o._count._all)
  return out
}

export const workspaceRouter = router({
  /** The caller's tasks: works where the matrix gives them something to do
   *  now, or where they are assigned a review, a proof or a copyedit. */
  tasks: protectedProcedure
    .input(z.object({ limit: z.number().int().min(1).max(200).default(100) }).default({}))
    .query(async ({ ctx, input }): Promise<Task[]> => {
      const { user, prisma } = ctx
      // The scoped client: only works within the caller's reach.
      const works = await prisma.submission.findMany({
        where: { tenantId: user.tenantId, status: { notIn: [...CLOSED] } },
        orderBy: { updatedAt: 'desc' }, take: input.limit, select: workSelect,
      })
      if (!works.length) return []
      const ids = works.map(w => w.id)
      const [counts, reviews, proofs, copyEdits] = await Promise.all([
        fileCounts(prisma, ids),
        prisma.review.findMany({ where: { submissionId: { in: ids }, reviewerId: user.id, status: { in: [...ACTIVE_REVIEW] } }, select: { id: true, submissionId: true, status: true } }),
        prisma.proofReview.findMany({ where: { submissionId: { in: ids }, reviewerId: user.id, status: { in: [...ACTIVE_PROOF] } }, select: { id: true, submissionId: true, status: true } }),
        prisma.copyEdit.findMany({ where: { submissionId: { in: ids }, editorId: user.id, status: { in: [...ACTIVE_COPYEDIT] } }, select: { id: true, submissionId: true, status: true } }),
      ])
      const assigned = new Map<string, Assignment[]>()
      const push = (a: Assignment & { submissionId: string }) => {
        const list = assigned.get(a.submissionId) ?? []
        list.push({ type: a.type, id: a.id, status: a.status, href: a.href })
        assigned.set(a.submissionId, list)
      }
      for (const r of reviews) push({ ...r, type: 'review', href: `/dashboard/reviews/${r.id}` })
      for (const p of proofs) push({ ...p, type: 'proof', href: `/dashboard/submissions/${p.submissionId}/proof/${p.id}` })
      for (const c of copyEdits) push({ ...c, type: 'copyedit', href: `/dashboard/copyediting/${c.id}` })

      const tasks: Task[] = []
      for (const w of works) {
        const acc = await workAccess(prisma, user, w)
        const c = counts.get(w.id) ?? { format: null, counts: {} }
        const files = shellFiles(acc, c.format, c.counts)
        const assignments = assigned.get(w.id) ?? []
        if (!assignments.length && !files.some(f => atLeast(f.access, 'comment'))) continue
        tasks.push({
          submissionId: w.id, title: w.title, status: w.status, workflowKey: w.workflowKey,
          publication: w.publication?.title ?? null, flow: acc.flow, rows: acc.rows,
          files, assignments, updatedAt: w.updatedAt,
        })
      }
      return tasks
    }),

  /** One file of a work, for the editor that opens it: the level, the
   *  editor, and what that editor needs. */
  open: protectedProcedure
    .input(z.object({ submissionId: z.string().uuid(), file: z.enum(FILE_KINDS) }))
    .query(async ({ ctx, input }) => {
      const { user, prisma, minio } = ctx
      const sub = await prisma.submission.findFirst({
        where: { id: input.submissionId, tenantId: user.tenantId },
        select: { ...workSelect, abstract: true, keywords: true, coAuthors: true },
      })
      if (!sub) throw new TRPCError({ code: 'NOT_FOUND' })
      const acc = await workAccess(prisma, user, sub)
      const access = acc.files[input.file]
      if (!listedInShell(input.file, access))
        throw new TRPCError({ code: 'FORBIDDEN', message: access === 'none' ? 'You cannot open this file' : 'There is nothing for you to do with this file at this stage' })
      const counts = (await fileCounts(prisma, [sub.id])).get(sub.id) ?? { format: null, counts: {} }
      const [shell] = shellFiles(acc, counts.format, counts.counts).filter(f => f.file === input.file)
      const work = {
        id: sub.id, title: sub.title, status: sub.status, workflowKey: sub.workflowKey,
        publication: sub.publication?.title ?? null, flow: acc.flow, rows: acc.rows, own: acc.own,
      }
      const inline = (key: string) => minio.client.presignedGetObject(minio.bucket, key, 3600)
      const attachment = (key: string, name: string) => minio.client.presignedGetObject(minio.bucket, key, 900, {
        'response-content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
        'response-content-type': 'application/octet-stream',
      })

      let items: unknown = null
      switch (input.file) {
        case 'manuscript': {
          items = await prisma.manuscript.findFirst({
            where: { submissionId: sub.id, isLatest: true },
            select: { id: true, version: true, format: true, fileSizeBytes: true, uploadedAt: true },
          })
          break
        }
        case 'artwork':
        case 'cover': {
          const assets = await prisma.asset.findMany({
            where: { submissionId: sub.id, ...(input.file === 'cover' ? { assetType: 'COVER' } : { assetType: { not: 'COVER' } }) },
            orderBy: { uploadedAt: 'asc' },
            select: { id: true, filename: true, assetType: true, figureLabel: true, caption: true, altText: true, status: true, mimeType: true, minioKey: true, minioKeyProcessed: true },
          })
          // Shown as images (an <img> runs no scripts, SVG included).
          items = await Promise.all(assets.map(async ({ minioKey, minioKeyProcessed, ...a }) => ({
            ...a, url: a.mimeType.startsWith('image/') ? await inline(minioKeyProcessed ?? minioKey) : null,
          })))
          break
        }
        case 'proof': {
          // Their own proof rounds; those who run production or proofread
          // see every round of the work.
          const mineOnly = acc.own
          const rounds = await prisma.proofReview.findMany({
            where: { submissionId: sub.id, ...(mineOnly ? { reviewerId: user.id } : {}) },
            orderBy: { createdAt: 'desc' },
            select: { id: true, status: true, createdAt: true, reviewerId: true, reviewer: { select: { firstName: true, lastName: true, email: true } } },
          })
          items = rounds.map(r => ({
            id: r.id, status: r.status, createdAt: r.createdAt, mine: r.reviewerId === user.id,
            reviewer: [r.reviewer.firstName, r.reviewer.lastName].filter(Boolean).join(' ') || r.reviewer.email,
          }))
          break
        }
        case 'epub': {
          const outs = await prisma.output.findMany({
            where: { submissionId: sub.id, format: 'EPUB' }, orderBy: { createdAt: 'desc' }, take: 10,
            select: { id: true, status: true, version: true, createdAt: true, minioKey: true, errorMessage: true, validationReport: true },
          })
          // "Completed" only says the file was made: epubcheck's verdict is
          // what says whether it can go out.
          items = await Promise.all(outs.map(async ({ minioKey, validationReport, ...o }) => ({
            ...o, validation: (validationReport as { status?: string } | null)?.status ?? null,
            url: o.status === 'COMPLETED' && minioKey ? await attachment(minioKey, `ebook-v${o.version}.epub`) : null,
          })))
          break
        }
        case 'template': {
          const templates = await prisma.layoutTemplate.findMany({
            where: {
              tenantId: user.tenantId,
              OR: [
                { publicationId: sub.publicationId },
                ...(sub.publication?.publisherId ? [{ publisherId: sub.publication.publisherId, publicationId: null }] : []),
                { publisherId: null, publicationId: null },
              ],
            },
            orderBy: [{ isDefault: 'desc' }, { updatedAt: 'desc' }],
            select: { id: true, name: true, targetEngine: true, status: true, isDefault: true, version: true, publicationId: true, publisherId: true },
          })
          items = templates.map(t => ({ ...t, scope: t.publicationId ? 'publication' : t.publisherId ? 'publisher' : 'organisation' }))
          break
        }
        case 'metadata': {
          items = { title: sub.title, abstract: sub.abstract, keywords: sub.keywords, coAuthors: sub.coAuthors }
          break
        }
        default: items = null // master: the content master panel lists its versions; index: W13
      }
      return { work, ...shell!, items }
    }),
})
