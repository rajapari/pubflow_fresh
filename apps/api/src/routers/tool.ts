import { z } from 'zod'
import { randomBytes } from 'node:crypto'
import { TRPCError } from '@trpc/server'
import { BUILTIN_TOOLS, ToolManifestSchema, isAuditViewer, type ToolManifest } from '@pubflow/types'
import { router, protectedProcedure, setupProcedure, workflowProcedure } from '../trpc/procedures.js'
import { assertScope, scopeWhere } from '../lib/production-scope.js'
import { BUILTIN_KEYS, assertToolEndpoint, registrationManifest } from '../lib/tools.js'

// Tool registry (X2). Every tool — PubFlow's own bots and third-party tools
// an organisation registers — has a manifest, answers with suggestions, a
// report and a confidence, and can be switched on or off for the
// organisation, a publisher or a journal (most specific wins). Registering a
// tool needs no code change: its manifest and address are enough.

const Scope = z.object({
  publicationId: z.string().uuid().optional(),
  publisherId:   z.string().uuid().optional(),
})

const adminProcedure = protectedProcedure.use(({ ctx, next }) => {
  if (!isAuditViewer(ctx.user.role))
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Registering tools is for organisation admins and the editor-in-chief' })
  return next({ ctx })
})

const newSecret = () => randomBytes(32).toString('hex')

function parseManifest(input: unknown): ToolManifest {
  const r = ToolManifestSchema.safeParse(input)
  if (!r.success) {
    const i = r.error.issues[0]!
    throw new TRPCError({ code: 'BAD_REQUEST', message: `Manifest ${i.path.join('.') || ''}: ${i.message}`.replace('Manifest : ', 'Manifest: ') })
  }
  if (BUILTIN_KEYS.has(r.data.key)) throw new TRPCError({ code: 'BAD_REQUEST', message: `"${r.data.key}" is one of PubFlow's own tools; choose another key` })
  if (r.data.vendor === 'PubFlow') throw new TRPCError({ code: 'BAD_REQUEST', message: 'Name the tool’s own vendor' })
  return r.data
}

export type ToolLevel = 'organisation' | 'publisher' | 'journal'
export type ToolEntry = {
  manifest: ToolManifest
  external: boolean
  registrationId: string | null
  active: boolean
  /** On for this scope, after inheritance. */
  enabled: boolean
  /** Where that comes from; null = the default (on). */
  setAt: ToolLevel | null
}

const levelOf = (r: { publisherId: string | null; publicationId: string | null }): ToolLevel =>
  r.publicationId ? 'journal' : r.publisherId ? 'publisher' : 'organisation'
const rank = { journal: 0, publisher: 1, organisation: 2 } as const

export type ToolRunRow = {
  id: string; toolKey: string; toolName: string; toolVersion: string; vendor: string; external: boolean
  status: 'RUNNING' | 'DONE' | 'FAILED'
  suggestions: unknown; report: unknown; confidence: number | null; error: string | null
  createdAt: Date; finishedAt: Date | null
}

export const toolRouter = router({
  // Every tool with its manifest and whether it is on here.
  list: setupProcedure
    .input(Scope.default({}))
    .query(async ({ ctx, input }): Promise<ToolEntry[]> => {
      const { user, prisma } = ctx
      await assertScope(prisma, user.tenantId, input)
      let publisherId = input.publisherId ?? null
      if (input.publicationId) {
        publisherId = (await prisma.publication.findFirst({ where: { id: input.publicationId, tenantId: user.tenantId }, select: { publisherId: true } }))?.publisherId ?? null
      }
      const settings = await prisma.toolSetting.findMany({
        where: {
          tenantId: user.tenantId,
          OR: [
            { publisherId: null, publicationId: null },
            ...(publisherId ? [{ publisherId, publicationId: null }] : []),
            ...(input.publicationId ? [{ publicationId: input.publicationId }] : []),
          ],
        },
      })
      const regs = await prisma.toolRegistration.findMany({ where: { tenantId: user.tenantId }, orderBy: { createdAt: 'asc' } })
      const entries = [
        ...BUILTIN_TOOLS.map(m => ({ manifest: m, external: false, registrationId: null, active: true })),
        ...regs.flatMap(r => { const m = registrationManifest(r.manifest); return m ? [{ manifest: m, external: true, registrationId: r.id, active: r.active }] : [] }),
      ]
      return entries.map(e => {
        const own = settings.filter(s => s.toolKey === e.manifest.key).sort((a, b) => rank[levelOf(a)] - rank[levelOf(b)])[0]
        return { ...e, enabled: own?.enabled ?? true, setAt: own ? levelOf(own) : null }
      })
    }),

  setEnabled: setupProcedure
    .input(Scope.extend({ key: z.string().max(50), enabled: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      const { user, prisma } = ctx
      await assertScope(prisma, user.tenantId, input)
      const known = BUILTIN_KEYS.has(input.key)
        || await prisma.toolRegistration.findFirst({ where: { tenantId: user.tenantId, key: input.key }, select: { id: true } })
      if (!known) throw new TRPCError({ code: 'NOT_FOUND', message: 'No such tool' })
      const where = { tenantId: user.tenantId, toolKey: input.key, ...scopeWhere(input) }
      try {
        return await prisma.$transaction(async (tx) => {
          const existing = await tx.toolSetting.findFirst({ where, select: { id: true } })
          return existing
            ? tx.toolSetting.update({ where: { id: existing.id }, data: { enabled: input.enabled, updatedById: user.id } })
            : tx.toolSetting.create({ data: { ...where, enabled: input.enabled, updatedById: user.id } })
        })
      } catch (err) {
        if ((err as { code?: string }).code === 'P2002') throw new TRPCError({ code: 'CONFLICT', message: 'Someone changed this tool at the same moment. Reload and try again.' })
        throw err
      }
    }),

  /** Back to what applies from above (or the default). */
  reset: setupProcedure
    .input(Scope.extend({ key: z.string().max(50) }))
    .mutation(async ({ ctx, input }) => {
      const { user, prisma } = ctx
      await assertScope(prisma, user.tenantId, input)
      const r = await prisma.toolSetting.deleteMany({ where: { tenantId: user.tenantId, toolKey: input.key, ...scopeWhere(input) } })
      return { removed: r.count }
    }),

  // ── Third-party tools ────────────────────────────────

  registrations: adminProcedure.query(async ({ ctx }) => {
    const regs = await ctx.prisma.toolRegistration.findMany({
      where: { tenantId: ctx.user.tenantId }, orderBy: { createdAt: 'asc' },
      select: { id: true, key: true, manifest: true, endpointUrl: true, active: true, createdAt: true, updatedAt: true },
    })
    return regs.map(r => ({ ...r, manifest: registrationManifest(r.manifest) }))
  }),

  /** The signing secret is shown here once, and on rotation. */
  register: adminProcedure
    .input(z.object({ manifest: z.unknown(), endpointUrl: z.string().trim().max(500) }))
    .mutation(async ({ ctx, input }) => {
      const manifest = parseManifest(input.manifest)
      assertToolEndpoint(input.endpointUrl)
      const taken = await ctx.prisma.toolRegistration.findFirst({ where: { tenantId: ctx.user.tenantId, key: manifest.key }, select: { id: true } })
      if (taken) throw new TRPCError({ code: 'CONFLICT', message: `A tool with the key "${manifest.key}" is already registered` })
      const secret = newSecret()
      const reg = await ctx.prisma.toolRegistration.create({
        data: { tenantId: ctx.user.tenantId, key: manifest.key, manifest, endpointUrl: input.endpointUrl, secret, createdById: ctx.user.id },
        select: { id: true, key: true },
      })
      return { ...reg, secret }
    }),

  update: adminProcedure
    .input(z.object({ id: z.string().uuid(), manifest: z.unknown().optional(), endpointUrl: z.string().trim().max(500).optional(), active: z.boolean().optional() }))
    .mutation(async ({ ctx, input }) => {
      const reg = await ctx.prisma.toolRegistration.findFirst({ where: { id: input.id, tenantId: ctx.user.tenantId } })
      if (!reg) throw new TRPCError({ code: 'NOT_FOUND' })
      const data: { manifest?: ToolManifest; endpointUrl?: string; active?: boolean } = {}
      if (input.manifest !== undefined) {
        data.manifest = parseManifest(input.manifest)
        if (data.manifest.key !== reg.key) throw new TRPCError({ code: 'BAD_REQUEST', message: 'A tool keeps its key; register a new tool instead' })
      }
      if (input.endpointUrl !== undefined) { assertToolEndpoint(input.endpointUrl); data.endpointUrl = input.endpointUrl }
      if (input.active !== undefined) data.active = input.active
      return ctx.prisma.toolRegistration.update({ where: { id: reg.id }, data, select: { id: true, key: true, active: true } })
    }),

  rotateSecret: adminProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      const reg = await ctx.prisma.toolRegistration.findFirst({ where: { id: input.id, tenantId: ctx.user.tenantId }, select: { id: true } })
      if (!reg) throw new TRPCError({ code: 'NOT_FOUND' })
      const secret = newSecret()
      await ctx.prisma.toolRegistration.update({ where: { id: reg.id }, data: { secret } })
      return { id: reg.id, secret }
    }),

  /** Removes the tool and its on/off settings; its past runs stay on the articles. */
  remove: adminProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      const reg = await ctx.prisma.toolRegistration.findFirst({ where: { id: input.id, tenantId: ctx.user.tenantId }, select: { id: true, key: true } })
      if (!reg) throw new TRPCError({ code: 'NOT_FOUND' })
      await ctx.prisma.$transaction([
        ctx.prisma.toolSetting.deleteMany({ where: { tenantId: ctx.user.tenantId, toolKey: reg.key } }),
        ctx.prisma.toolRegistration.delete({ where: { id: reg.id } }),
      ])
      return { id: reg.id }
    }),

  // ── Results ──────────────────────────────────────────

  /** Runs on one article, newest first, in the contract's shape. */
  runs: workflowProcedure
    .input(z.object({ submissionId: z.string().uuid() }))
    .query(async ({ ctx, input }): Promise<ToolRunRow[]> => {
      // The scoped client: a vendor sees only articles assigned to it.
      const sub = await ctx.prisma.submission.findFirst({ where: { id: input.submissionId, tenantId: ctx.user.tenantId }, select: { id: true } })
      if (!sub) throw new TRPCError({ code: 'NOT_FOUND' })
      return ctx.prisma.toolRun.findMany({
        where: { submissionId: sub.id }, orderBy: { createdAt: 'desc' }, take: 50,
        select: { id: true, toolKey: true, toolName: true, toolVersion: true, vendor: true, external: true, status: true, suggestions: true, report: true, confidence: true, error: true, createdAt: true, finishedAt: true },
      })
    }),
})
