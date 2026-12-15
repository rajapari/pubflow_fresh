// Publisher setup (production editors, chief editors, admins): publishers,
// which journals belong to them, and the production settings a publisher
// sets for all its journals / a journal overrides for itself.
import { z } from 'zod'
import { TRPCError } from '@trpc/server'
import type { Prisma, PrismaClient } from '@pubflow/db'
import {
  ProductionSectionSchemas, PRODUCTION_SECTIONS, mergeProductionSettings, storedSections,
  LICENSE_INFO, copyrightStatement, type ProductionSection,
} from '@pubflow/types'
import { router, protectedProcedure, setupProcedure } from '../trpc/procedures.js'
import { assertScope, journalProductionSettings } from '../lib/production-scope.js'

const SectionEnum = z.enum(PRODUCTION_SECTIONS as [ProductionSection, ...ProductionSection[]])
const ProfileScope = z.object({
  publisherId:   z.string().uuid().optional(),
  publicationId: z.string().uuid().optional(),
}).refine(s => !!s.publisherId !== !!s.publicationId, { message: 'Choose a publisher or a journal' })

async function uniqueName<T>(fn: () => Promise<T>, name: string): Promise<T> {
  try {
    return await fn()
  } catch (err) {
    if ((err as { code?: string }).code === 'P2002')
      throw new TRPCError({ code: 'CONFLICT', message: `A publisher called "${name}" already exists` })
    throw err
  }
}

/** A file picked in settings must be the right kind and visible from the
 *  scope (the scope's own files, or its publisher's for a journal). */
async function assertFileUsable(
  prisma: PrismaClient, tenantId: string, scope: { publisherId?: string; publicationId?: string },
  fileId: string, kind: 'FONT' | 'ICC_PROFILE', label: string,
) {
  const OR: object[] = []
  if (scope.publisherId) OR.push({ publisherId: scope.publisherId })
  if (scope.publicationId) {
    OR.push({ publicationId: scope.publicationId })
    const pub = await prisma.publication.findUnique({ where: { id: scope.publicationId }, select: { publisherId: true } })
    if (pub?.publisherId) OR.push({ publisherId: pub.publisherId })
  }
  const f = await prisma.setupFile.findFirst({ where: { id: fileId, tenantId, kind, OR }, select: { id: true } })
  if (!f) throw new TRPCError({ code: 'BAD_REQUEST', message: `The selected ${label} isn't uploaded for this ${scope.publisherId ? 'publisher' : 'journal'}.` })
}

export const publisherRouter = router({
  list: setupProcedure.query(async ({ ctx }) => {
    return ctx.prisma.publisher.findMany({
      where: { tenantId: ctx.user.tenantId },
      select: {
        id: true, name: true,
        _count: { select: { publications: true } },
        productionProfile: { select: { updatedAt: true } },
        setupFiles: { where: { kind: 'LOGO' }, select: { id: true } },
      },
      orderBy: { name: 'asc' },
    })
  }),

  byId: setupProcedure
    .input(z.object({ id: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      const p = await ctx.prisma.publisher.findFirst({
        where: { id: input.id, tenantId: ctx.user.tenantId },
        select: {
          id: true, name: true,
          publications: {
            select: { id: true, title: true, type: true, issn: true, status: true, productionProfile: { select: { settings: true } } },
            orderBy: { title: 'asc' },
          },
        },
      })
      if (!p) throw new TRPCError({ code: 'NOT_FOUND' })
      return {
        ...p,
        publications: p.publications.map(({ productionProfile, ...j }) => ({
          ...j, overrides: Object.keys(storedSections(productionProfile?.settings)) as ProductionSection[],
        })),
      }
    }),

  // Journals not yet attached to any publisher (to add to one).
  unassignedJournals: setupProcedure.query(async ({ ctx }) => {
    return ctx.prisma.publication.findMany({
      where: { tenantId: ctx.user.tenantId, publisherId: null, status: 'ACTIVE' },
      select: { id: true, title: true, type: true },
      orderBy: { title: 'asc' },
    })
  }),

  create: setupProcedure
    .input(z.object({ name: z.string().trim().min(2).max(200) }))
    .mutation(async ({ ctx, input }) => {
      return uniqueName(() => ctx.prisma.publisher.create({
        data: { tenantId: ctx.user.tenantId, name: input.name },
        select: { id: true, name: true },
      }), input.name)
    }),

  rename: setupProcedure
    .input(z.object({ id: z.string().uuid(), name: z.string().trim().min(2).max(200) }))
    .mutation(async ({ ctx, input }) => {
      await assertScope(ctx.prisma, ctx.user.tenantId, { publisherId: input.id })
      return uniqueName(() => ctx.prisma.publisher.update({
        where: { id: input.id }, data: { name: input.name }, select: { id: true, name: true },
      }), input.name)
    }),

  // Attach a journal to a publisher (or detach with null). Its own
  // overrides, templates and files stay with the journal.
  setJournalPublisher: setupProcedure
    .input(z.object({ publicationId: z.string().uuid(), publisherId: z.string().uuid().nullable() }))
    .mutation(async ({ ctx, input }) => {
      const { prisma, user } = ctx
      await assertScope(prisma, user.tenantId, { publicationId: input.publicationId })
      if (input.publisherId) await assertScope(prisma, user.tenantId, { publisherId: input.publisherId })
      return prisma.publication.update({
        where: { id: input.publicationId },
        data: { publisherId: input.publisherId },
        select: { id: true, publisherId: true },
      })
    }),

  // ── Production settings ────────────────────────────────────────────────

  // What's stored at this level, what's in effect, and where each section
  // comes from ('journal' | 'publisher' | 'default').
  settings: setupProcedure
    .input(ProfileScope)
    .query(async ({ ctx, input }) => {
      const { prisma, user } = ctx
      await assertScope(prisma, user.tenantId, input)
      if (input.publisherId) {
        const profile = await prisma.productionProfile.findUnique({ where: { publisherId: input.publisherId } })
        const { settings, source } = mergeProductionSettings(profile?.settings, undefined)
        return { stored: storedSections(profile?.settings), effective: settings, source, publisher: null, updatedAt: profile?.updatedAt ?? null }
      }
      const profile = await prisma.productionProfile.findUnique({ where: { publicationId: input.publicationId! } })
      const eff = await journalProductionSettings(prisma, user.tenantId, input.publicationId!)
      return { stored: storedSections(profile?.settings), effective: eff.settings, source: eff.source, publisher: eff.publisher, updatedAt: profile?.updatedAt ?? null }
    }),

  // Set one section for a publisher, or override it for one journal.
  updateSection: setupProcedure
    .input(ProfileScope.and(z.object({ section: SectionEnum, values: z.unknown() })))
    .mutation(async ({ ctx, input }) => {
      const { prisma, user } = ctx
      await assertScope(prisma, user.tenantId, input)
      const parsed = ProductionSectionSchemas[input.section].safeParse(input.values)
      if (!parsed.success)
        throw new TRPCError({ code: 'BAD_REQUEST', message: parsed.error.issues.map(i => i.message).join('; ') })
      const values = parsed.data as Record<string, unknown>
      const scope = { publisherId: input.publisherId, publicationId: input.publicationId }

      if (input.section === 'colour') {
        if (values.iccProfile === 'CUSTOM') {
          if (!values.customIccFileId) throw new TRPCError({ code: 'BAD_REQUEST', message: 'Choose the uploaded ICC profile to use' })
          await assertFileUsable(prisma, user.tenantId, scope, values.customIccFileId as string, 'ICC_PROFILE', 'ICC profile')
        } else values.customIccFileId = null
      }
      if (input.section === 'typography') {
        for (const k of ['bodyRegular', 'bodyBold', 'bodyItalic', 'bodyBoldItalic'] as const)
          if (values[k]) await assertFileUsable(prisma, user.tenantId, scope, values[k] as string, 'FONT', 'font')
        if (!values.bodyRegular && (values.bodyBold || values.bodyItalic || values.bodyBoldItalic))
          throw new TRPCError({ code: 'BAD_REQUEST', message: 'Choose the regular body font first' })
      }

      const where = input.publisherId ? { publisherId: input.publisherId } : { publicationId: input.publicationId! }
      const existing = await prisma.productionProfile.findUnique({ where })
      const settings = { ...storedSections(existing?.settings), [input.section]: values } as Prisma.InputJsonValue
      await prisma.productionProfile.upsert({
        where,
        create: { tenantId: user.tenantId, ...where, settings, updatedById: user.id },
        update: { settings, updatedById: user.id },
      })
      return { success: true }
    }),

  // Publisher: back to built-in defaults. Journal: use the publisher's again.
  resetSection: setupProcedure
    .input(ProfileScope.and(z.object({ section: SectionEnum })))
    .mutation(async ({ ctx, input }) => {
      const { prisma, user } = ctx
      await assertScope(prisma, user.tenantId, input)
      const where = input.publisherId ? { publisherId: input.publisherId } : { publicationId: input.publicationId! }
      const existing = await prisma.productionProfile.findUnique({ where })
      if (!existing) return { success: true }
      const { [input.section]: _removed, ...rest } = storedSections(existing.settings)
      await prisma.productionProfile.update({ where, data: { settings: rest as Prisma.InputJsonValue, updatedById: user.id } })
      return { success: true }
    }),

  // Effective production requirements for a journal — read-only, for the
  // production staff who have to meet them (typesetters, artwork editors…).
  requirements: protectedProcedure
    .input(z.object({ publicationId: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      const { prisma, user } = ctx
      if (['AUTHOR', 'READER', 'PEER_REVIEWER', 'CHAPTER_AUTHOR'].includes(user.role)) throw new TRPCError({ code: 'FORBIDDEN' })
      const { settings, source, publisher } = await journalProductionSettings(prisma, user.tenantId, input.publicationId)
      return { settings, source, publisher }
    }),

  // What an author needs when submitting to a journal: the licences on
  // offer, the copyright line, and the author kit downloads.
  authorInfo: protectedProcedure
    .input(z.object({ publicationId: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      const { prisma, user } = ctx
      const { settings, publisher } = await journalProductionSettings(prisma, user.tenantId, input.publicationId)
      const files = await prisma.setupFile.findMany({
        where: {
          tenantId: user.tenantId, kind: 'AUTHOR_KIT',
          OR: [{ publicationId: input.publicationId }, ...(publisher ? [{ publisherId: publisher.id }] : [])],
        },
        select: { id: true, name: true, filename: true, size: true },
        orderBy: { name: 'asc' },
      })
      const { holder } = copyrightStatement(settings.licence, new Date().getFullYear(), publisher?.name ?? null)
      return {
        licences: settings.licence.allowed.map(l => ({ value: l, ...LICENSE_INFO[l] })),
        defaultLicence: settings.licence.defaultLicence,
        copyrightHolder: holder,
        authorKit: files,
      }
    }),
})
