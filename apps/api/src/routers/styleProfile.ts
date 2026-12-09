import { z } from 'zod'
import { TRPCError } from '@trpc/server'
import { router, protectedProcedure, setupProcedure } from '../trpc/procedures.js'
import { assertScope, journalChain, scopeWhere } from '../lib/production-scope.js'

// @@unique([tenantId, name]) — turn Prisma's P2002 into a readable error
// instead of a 500 when an editor reuses a profile name.
async function uniqueName<T>(fn: () => Promise<T>, name: string): Promise<T> {
  try {
    return await fn()
  } catch (err) {
    if ((err as { code?: string }).code === 'P2002')
      throw new TRPCError({ code: 'CONFLICT', message: `A style profile called "${name}" already exists` })
    throw err
  }
}

const StyleManualEnum = z.enum([
  'INHOUSE','APA7','CHICAGO17','AMA11','MLA9','VANCOUVER','IEEE','CSE','HARVARD',
])

// CRUD for pluggable copyediting style profiles. A profile pairs a publisher
// style manual (APA/Chicago/AMA/…) with a CSL citation style and optional
// in-house overlay rules. Scope: one journal, all of a publisher's journals,
// or the whole organisation; the copyedit bot uses the most specific default
// (lib/production-scope.ts). Managed by production setup roles.
export const styleProfileRouter = router({
  // publicationId: what applies to that journal (journal + its publisher +
  // organisation). publisherId: that publisher's + organisation-wide.
  list: protectedProcedure
    .input(z.object({
      publicationId: z.string().uuid().optional(),
      publisherId:   z.string().uuid().optional(),
    }).default({}))
    .query(async ({ ctx, input }) => {
      const { user, prisma } = ctx
      let OR: object[] | undefined
      if (input.publicationId) OR = (await journalChain(prisma, user.tenantId, input.publicationId)).OR
      else if (input.publisherId) OR = [{ publisherId: input.publisherId, publicationId: null }, { publisherId: null, publicationId: null }]
      return prisma.styleProfile.findMany({
        where: { tenantId: user.tenantId, ...(OR ? { OR } : {}) },
        orderBy: [{ isDefault: 'desc' }, { name: 'asc' }],
      })
    }),

  create: setupProcedure
    .input(z.object({
      name:          z.string().min(2).max(100),
      manual:        StyleManualEnum.default('INHOUSE'),
      cslStyle:      z.string().min(1).max(100).default('apa'),
      houseRules:    z.array(z.string().min(3).max(500)).max(50).default([]),
      publicationId: z.string().uuid().optional(),
      publisherId:   z.string().uuid().optional(),
      isDefault:     z.boolean().default(false),
    }))
    .mutation(async ({ ctx, input }) => {
      const { user, prisma } = ctx
      await assertScope(prisma, user.tenantId, input)
      const scope = scopeWhere(input)

      return uniqueName(() => prisma.$transaction(async (tx) => {
        // Only one default per scope (journal, publisher or organisation).
        if (input.isDefault) {
          await tx.styleProfile.updateMany({
            where: { tenantId: user.tenantId, ...scope },
            data:  { isDefault: false },
          })
        }
        return tx.styleProfile.create({
          data: {
            tenantId:   user.tenantId,
            ...scope,
            name:       input.name,
            manual:     input.manual,
            cslStyle:   input.cslStyle,
            houseRules: input.houseRules,
            isDefault:  input.isDefault,
          },
        })
      }), input.name)
    }),

  update: setupProcedure
    .input(z.object({
      id:         z.string().uuid(),
      name:       z.string().min(2).max(100).optional(),
      manual:     StyleManualEnum.optional(),
      cslStyle:   z.string().min(1).max(100).optional(),
      houseRules: z.array(z.string().min(3).max(500)).max(50).optional(),
      isDefault:  z.boolean().optional(),
    }))
    .mutation(async ({ ctx, input }) => {
      const { user, prisma } = ctx
      const existing = await prisma.styleProfile.findFirst({
        where: { id: input.id, tenantId: user.tenantId },
      })
      if (!existing) throw new TRPCError({ code: 'NOT_FOUND' })

      return uniqueName(() => prisma.$transaction(async (tx) => {
        if (input.isDefault) {
          await tx.styleProfile.updateMany({
            where: { tenantId: user.tenantId, ...scopeWhere(existing), id: { not: input.id } },
            data:  { isDefault: false },
          })
        }
        return tx.styleProfile.update({
          where: { id: input.id },
          data: {
            ...(input.name       !== undefined ? { name: input.name } : {}),
            ...(input.manual     !== undefined ? { manual: input.manual } : {}),
            ...(input.cslStyle   !== undefined ? { cslStyle: input.cslStyle } : {}),
            ...(input.houseRules !== undefined ? { houseRules: input.houseRules } : {}),
            ...(input.isDefault  !== undefined ? { isDefault: input.isDefault } : {}),
          },
        })
      }), input.name ?? existing.name)
    }),

  delete: setupProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      const { user, prisma } = ctx
      const existing = await prisma.styleProfile.findFirst({
        where: { id: input.id, tenantId: user.tenantId },
      })
      if (!existing) throw new TRPCError({ code: 'NOT_FOUND' })
      await prisma.styleProfile.delete({ where: { id: input.id } })
      return { success: true }
    }),
})
