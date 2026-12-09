// Files a production editor uploads to set up a publisher, a journal or an
// issue: logos, covers, author kits (Word/LaTeX templates, guideline PDFs),
// licensed fonts and ICC colour profiles. Two-step upload like manuscripts:
// getUploadUrl reserves a storage key (Redis, 1h), the browser PUTs the
// file, confirmUpload checks the real bytes before anything is recorded.
import { z } from 'zod'
import { randomUUID } from 'node:crypto'
import { TRPCError } from '@trpc/server'
import type { PrismaClient, SetupFileKind } from '@pubflow/db'
import { isSetupManager } from '@pubflow/types'
import { router, protectedProcedure, setupProcedure } from '../trpc/procedures.js'
import { assertScope } from '../lib/production-scope.js'
import { minioReader, sniff } from '../lib/file-inspect.js'

const KindEnum = z.enum(['LOGO', 'COVER', 'AUTHOR_KIT', 'FONT', 'ICC_PROFILE'])
type Kind = z.infer<typeof KindEnum>

const ScopeSchema = z.object({
  publisherId:   z.string().uuid().optional(),
  publicationId: z.string().uuid().optional(),
  issueId:       z.string().uuid().optional(),
}).refine(s => [s.publisherId, s.publicationId, s.issueId].filter(Boolean).length === 1,
  { message: 'Choose exactly one of publisher, journal or issue' })
type ScopeInput = z.infer<typeof ScopeSchema>
const scopeLevel = (s: ScopeInput) => s.publisherId ? 'publisher' : s.publicationId ? 'journal' : 'issue'

const MB = 1024 * 1024
// What each kind accepts: where it can live, file extensions, size cap, and
// what the first bytes must look like.
const RULES: Record<Kind, {
  label: string; levels: Array<'publisher' | 'journal' | 'issue'>; ext: string[]; maxBytes: number
  check: (head: Buffer, ext: string) => boolean
  single: boolean
}> = {
  LOGO: {
    label: 'logo', levels: ['publisher', 'journal'], ext: ['.png', '.jpg', '.jpeg', '.webp'], maxBytes: 10 * MB,
    check: h => ['png', 'jpeg', 'webp'].includes(sniff(h) ?? ''), single: true,
  },
  COVER: {
    label: 'cover', levels: ['journal', 'issue'], ext: ['.png', '.jpg', '.jpeg', '.webp'], maxBytes: 20 * MB,
    check: h => ['png', 'jpeg', 'webp'].includes(sniff(h) ?? ''), single: true,
  },
  AUTHOR_KIT: {
    label: 'author kit file', levels: ['publisher', 'journal'],
    ext: ['.docx', '.dotx', '.doc', '.dot', '.odt', '.ott', '.pdf', '.zip', '.tex', '.cls', '.sty', '.bst', '.bib', '.txt', '.md'],
    maxBytes: 50 * MB, single: false,
    check: (h, ext) => {
      const k = sniff(h)
      if (['.docx', '.dotx', '.odt', '.ott', '.zip'].includes(ext)) return k === 'zip'
      if (['.doc', '.dot'].includes(ext)) return k === 'ole'
      if (ext === '.pdf') return k === 'pdf'
      return !h.includes(0) // plain-text formats: no NUL bytes
    },
  },
  FONT: {
    label: 'font', levels: ['publisher', 'journal'], ext: ['.otf', '.ttf', '.ttc'], maxBytes: 30 * MB, single: false,
    check: h => {
      const tag = h.subarray(0, 4)
      return tag.equals(Buffer.from([0, 1, 0, 0])) || ['OTTO', 'true', 'ttcf'].includes(tag.toString('latin1'))
    },
  },
  ICC_PROFILE: {
    label: 'ICC profile', levels: ['publisher', 'journal'], ext: ['.icc', '.icm'], maxBytes: 10 * MB, single: false,
    check: h => h.length >= 40 && h.subarray(36, 40).toString('latin1') === 'acsp',
  },
}

const MIME: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.pdf': 'application/pdf', '.zip': 'application/zip',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.dotx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.template',
  '.doc': 'application/msword', '.dot': 'application/msword',
  '.odt': 'application/vnd.oasis.opendocument.text', '.ott': 'application/vnd.oasis.opendocument.text-template',
  '.otf': 'font/otf', '.ttf': 'font/ttf', '.ttc': 'font/collection',
  '.icc': 'application/vnd.iccprofile', '.icm': 'application/vnd.iccprofile',
}
const mimeFor = (ext: string) => MIME[ext] ?? 'text/plain; charset=utf-8'

const extOf = (filename: string) => {
  const i = filename.lastIndexOf('.')
  return i >= 0 ? filename.slice(i).toLowerCase() : ''
}

// Licensed fonts and colour profiles are production material, not for
// authors or reviewers to download.
const STAFF_ONLY: Kind[] = ['FONT', 'ICC_PROFILE']
const canDownload = (role: string, kind: Kind) =>
  !STAFF_ONLY.includes(kind) || isSetupManager(role) || role === 'TYPESETTER' || role === 'VENDOR_MANAGER' || role === 'SECTION_EDITOR'

const fileSelect = {
  id: true, kind: true, name: true, filename: true, mimeType: true, size: true, createdAt: true,
  publisherId: true, publicationId: true, issueId: true,
} as const

async function findFile(prisma: PrismaClient, tenantId: string, id: string) {
  const f = await prisma.setupFile.findFirst({ where: { id, tenantId } })
  if (!f) throw new TRPCError({ code: 'NOT_FOUND', message: 'File not found' })
  return f
}

// Where a font / ICC profile is selected in production settings — those
// can't be deleted out from under the bots.
async function usedIn(prisma: PrismaClient, tenantId: string, fileId: string): Promise<string[]> {
  const profiles = await prisma.productionProfile.findMany({
    where: { tenantId },
    select: { settings: true, publisher: { select: { name: true } }, publication: { select: { title: true } } },
  })
  return profiles
    .filter(p => JSON.stringify(p.settings).includes(fileId))
    .map(p => p.publication?.title ?? p.publisher?.name ?? 'a profile')
}

export const setupFileRouter = router({
  // Files in one scope. For a journal, `inherited` adds its publisher's
  // (logos, author kits, fonts, ICC profiles apply to all its journals).
  list: protectedProcedure
    .input(ScopeSchema.and(z.object({ kind: KindEnum.optional(), inherited: z.boolean().default(false) })))
    .query(async ({ ctx, input }) => {
      const { prisma, user } = ctx
      await assertScope(prisma, user.tenantId, input)
      const where: object[] = []
      if (input.publisherId) where.push({ publisherId: input.publisherId })
      if (input.issueId) where.push({ issueId: input.issueId })
      if (input.publicationId) {
        where.push({ publicationId: input.publicationId })
        if (input.inherited) {
          const pub = await prisma.publication.findUnique({ where: { id: input.publicationId }, select: { publisherId: true } })
          if (pub?.publisherId) where.push({ publisherId: pub.publisherId })
        }
      }
      const files = await prisma.setupFile.findMany({
        where: { tenantId: user.tenantId, OR: where, ...(input.kind ? { kind: input.kind } : {}) },
        select: fileSelect,
        orderBy: [{ kind: 'asc' }, { createdAt: 'desc' }],
      })
      return files.filter(f => canDownload(user.role, f.kind))
    }),

  getUploadUrl: setupProcedure
    .input(ScopeSchema.and(z.object({
      kind: KindEnum, filename: z.string().min(1).max(255), size: z.number().int().nonnegative(),
    })))
    .mutation(async ({ ctx, input }) => {
      const { prisma, user, minio, redis } = ctx
      const rule = RULES[input.kind]
      const level = scopeLevel(input)
      if (!rule.levels.includes(level))
        throw new TRPCError({ code: 'BAD_REQUEST', message: `A ${rule.label} can't be added to a ${level}.` })
      const ext = extOf(input.filename)
      if (!rule.ext.includes(ext))
        throw new TRPCError({ code: 'BAD_REQUEST', message: `"${input.filename}" isn't an accepted ${rule.label}. Accepted: ${rule.ext.join(', ')}` })
      if (input.size === 0) throw new TRPCError({ code: 'BAD_REQUEST', message: 'The file is empty.' })
      if (input.size > rule.maxBytes)
        throw new TRPCError({ code: 'BAD_REQUEST', message: `A ${rule.label} can be at most ${rule.maxBytes / MB} MB.` })
      await assertScope(prisma, user.tenantId, input)

      const scopeId = input.publisherId ?? input.publicationId ?? input.issueId
      const key = `setup/${user.tenantId}/${level}/${scopeId}/${input.kind.toLowerCase()}/${randomUUID()}${ext}`
      const mimeType = mimeFor(ext)
      const uploadUrl = await minio.getPresignedUrl(key)
      const uploadId = randomUUID()
      await redis.set(`setup-upload:${uploadId}`, JSON.stringify({
        tenantId: user.tenantId, userId: user.id, key, kind: input.kind, ext, mimeType,
        filename: input.filename, publisherId: input.publisherId ?? null,
        publicationId: input.publicationId ?? null, issueId: input.issueId ?? null,
      }), 'EX', 60 * 60)
      return { uploadId, uploadUrl, mimeType }
    }),

  confirmUpload: setupProcedure
    .input(z.object({ uploadId: z.string().uuid(), name: z.string().trim().min(1).max(150).optional() }))
    .mutation(async ({ ctx, input }) => {
      const { prisma, user, minio, redis } = ctx
      const raw = await redis.get(`setup-upload:${input.uploadId}`)
      const p = raw ? JSON.parse(raw) as {
        tenantId: string; userId: string; key: string; kind: Kind; ext: string; mimeType: string; filename: string
        publisherId: string | null; publicationId: string | null; issueId: string | null
      } : null
      if (!p || p.tenantId !== user.tenantId || p.userId !== user.id)
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'This upload has expired. Please upload the file again.' })
      await redis.del(`setup-upload:${input.uploadId}`)

      const rule = RULES[p.kind]
      let size: number
      try {
        size = (await minio.client.statObject(minio.bucket, p.key)).size
      } catch {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'The file was not uploaded.' })
      }
      const reject = async (message: string) => {
        await minio.client.removeObject(minio.bucket, p.key).catch(() => {})
        throw new TRPCError({ code: 'BAD_REQUEST', message })
      }
      if (size === 0) await reject('The file is empty.')
      if (size > rule.maxBytes) await reject(`A ${rule.label} can be at most ${rule.maxBytes / MB} MB.`)
      const head = await minioReader(minio.client, minio.bucket, p.key, size).read(0, Math.min(size, 64))
      if (!rule.check(head, p.ext))
        await reject(`"${p.filename}" doesn't look like a real ${p.ext} file — it may be damaged or have the wrong extension.`)

      const scope = { publisherId: p.publisherId, publicationId: p.publicationId, issueId: p.issueId }
      const name = input.name ?? p.filename.replace(/\.[^.]+$/, '')
      // Logos/covers: one per scope — the new one replaces the old.
      const replaced = rule.single
        ? await prisma.setupFile.findMany({ where: { tenantId: user.tenantId, kind: p.kind as SetupFileKind, ...scope } })
        : []
      const file = await prisma.$transaction(async (tx) => {
        if (replaced.length) await tx.setupFile.deleteMany({ where: { id: { in: replaced.map(r => r.id) } } })
        return tx.setupFile.create({
          data: {
            tenantId: user.tenantId, ...scope, kind: p.kind as SetupFileKind, name,
            filename: p.filename, minioKey: p.key, mimeType: p.mimeType, size, uploadedById: user.id,
          },
          select: fileSelect,
        })
      })
      for (const r of replaced) await minio.client.removeObject(minio.bucket, r.minioKey).catch(() => {})
      return file
    }),

  rename: setupProcedure
    .input(z.object({ id: z.string().uuid(), name: z.string().trim().min(1).max(150) }))
    .mutation(async ({ ctx, input }) => {
      await findFile(ctx.prisma, ctx.user.tenantId, input.id)
      return ctx.prisma.setupFile.update({ where: { id: input.id }, data: { name: input.name }, select: fileSelect })
    }),

  delete: setupProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      const { prisma, minio, user } = ctx
      const f = await findFile(prisma, user.tenantId, input.id)
      if (f.kind === 'FONT' || f.kind === 'ICC_PROFILE') {
        const where = await usedIn(prisma, user.tenantId, f.id)
        if (where.length)
          throw new TRPCError({ code: 'CONFLICT', message: `"${f.name}" is selected in the production settings of ${where.join(', ')}. Choose another ${RULES[f.kind].label} there first.` })
      }
      await prisma.setupFile.delete({ where: { id: f.id } })
      await minio.client.removeObject(minio.bucket, f.minioKey).catch(() => {})
      return { success: true }
    }),

  downloadUrl: protectedProcedure
    .input(z.object({ id: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      const { prisma, minio, user } = ctx
      const f = await findFile(prisma, user.tenantId, input.id)
      if (!canDownload(user.role, f.kind)) throw new TRPCError({ code: 'FORBIDDEN' })
      const url = await minio.client.presignedGetObject(minio.bucket, f.minioKey, 15 * 60, {
        'response-content-disposition': `attachment; filename="${f.filename.replace(/["\\\r\n]/g, '_')}"`,
      })
      return { url }
    }),
})
