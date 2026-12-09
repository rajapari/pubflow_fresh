// Vendor organisations (outsourced production). A chief editor creates the
// vendor, assigns whole journals to it and moves production users into it;
// the vendor's staff then see and work on only those journals (enforced by
// the scoped Prisma client, lib/access-scope.ts).
import { z } from 'zod'
import { TRPCError } from '@trpc/server'
import { router, protectedProcedure, chiefEditorProcedure } from '../trpc/procedures.js'

function conflictOnDuplicate(name: string) {
  return (err: unknown) => {
    if ((err as { code?: string }).code === 'P2002')
      throw new TRPCError({ code: 'CONFLICT', message: `A vendor called "${name}" already exists` })
    throw err
  }
}

export const vendorRouter = router({
  list: chiefEditorProcedure.query(async ({ ctx }) => {
    return ctx.prisma.vendor.findMany({
      where:   { tenantId: ctx.user.tenantId },
      include: {
        publications: { select: { id: true, title: true }, orderBy: { title: 'asc' } },
        users:        { select: { id: true, email: true, firstName: true, lastName: true, role: true, status: true } },
      },
      orderBy: { name: 'asc' },
    })
  }),

  // The calling vendor user's own organisation and journals.
  mine: protectedProcedure.query(async ({ ctx }) => {
    if (!ctx.user.vendorId) return null
    return ctx.prisma.vendor.findFirst({
      where:  { id: ctx.user.vendorId, tenantId: ctx.user.tenantId },
      select: { id: true, name: true, publications: { select: { id: true, title: true }, orderBy: { title: 'asc' } } },
    })
  }),

  create: chiefEditorProcedure
    .input(z.object({ name: z.string().trim().min(1).max(200), contactEmail: z.string().email().optional() }))
    .mutation(async ({ ctx, input }) => {
      return ctx.prisma.vendor
        .create({ data: { tenantId: ctx.user.tenantId, name: input.name, contactEmail: input.contactEmail ?? null } })
        .catch(conflictOnDuplicate(input.name))
    }),

  update: chiefEditorProcedure
    .input(z.object({
      id:           z.string().uuid(),
      name:         z.string().trim().min(1).max(200).optional(),
      contactEmail: z.string().email().nullable().optional(),
    }))
    .mutation(async ({ ctx, input }) => {
      const vendor = await ctx.prisma.vendor.findFirst({ where: { id: input.id, tenantId: ctx.user.tenantId } })
      if (!vendor) throw new TRPCError({ code: 'NOT_FOUND' })
      const { id, ...data } = input
      return ctx.prisma.vendor.update({ where: { id }, data }).catch(conflictOnDuplicate(input.name ?? vendor.name))
    }),

  // Only an empty vendor can be deleted: its users must be moved out (or
  // suspended and reassigned) first, so nobody silently gains in-house access.
  delete: chiefEditorProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      const vendor = await ctx.prisma.vendor.findFirst({
        where:   { id: input.id, tenantId: ctx.user.tenantId },
        include: { _count: { select: { users: true } } },
      })
      if (!vendor) throw new TRPCError({ code: 'NOT_FOUND' })
      if (vendor._count.users > 0)
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Move or remove the vendor\'s users before deleting it' })
      await ctx.prisma.vendor.delete({ where: { id: vendor.id } })
      return { deleted: true }
    }),

  // Assign a journal's production to a vendor (null = back in-house).
  setJournalVendor: chiefEditorProcedure
    .input(z.object({ publicationId: z.string().uuid(), vendorId: z.string().uuid().nullable() }))
    .mutation(async ({ ctx, input }) => {
      const pub = await ctx.prisma.publication.findFirst({
        where: { id: input.publicationId, tenantId: ctx.user.tenantId }, select: { id: true },
      })
      if (!pub) throw new TRPCError({ code: 'NOT_FOUND' })
      if (input.vendorId) {
        const vendor = await ctx.prisma.vendor.findFirst({
          where: { id: input.vendorId, tenantId: ctx.user.tenantId }, select: { id: true },
        })
        if (!vendor) throw new TRPCError({ code: 'NOT_FOUND', message: 'Vendor not found' })
      }
      return ctx.prisma.publication.update({
        where:  { id: pub.id },
        data:   { vendorId: input.vendorId },
        select: { id: true, vendorId: true },
      })
    }),
})
