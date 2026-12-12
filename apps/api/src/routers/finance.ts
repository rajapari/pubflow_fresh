// Finance / APC office: invoices, waivers, institutional agreements and the
// journals' APC prices. No editorial content (abstracts, manuscripts,
// reviews) is returned from here.
import { z } from 'zod'
import { TRPCError } from '@trpc/server'
import { Prisma } from '@pubflow/db'
import { QUEUES } from '@pubflow/types'
import { router, financeProcedure } from '../trpc/procedures.js'

const reportStatus = (r: unknown) =>
  r && typeof r === 'object' ? String((r as { status?: unknown }).status ?? '') : ''
// Once Stripe has an invoice, a waiver here would not reach the author.
const BILLED = new Set(['invoiced', 'paid', 'payment_failed'])

const domains = z.array(
  z.string().trim().toLowerCase().regex(/^(?!-)[a-z0-9-]+(\.[a-z0-9-]+)+$/, 'Enter a domain like uni.edu'),
).min(1).max(50)

const agreementFields = {
  name:            z.string().trim().min(1).max(200),
  emailDomains:    domains,
  discountPercent: z.number().int().min(1).max(100),
  validFrom:       z.coerce.date().nullable().optional(),
  validUntil:      z.coerce.date().nullable().optional(),
  active:          z.boolean().optional(),
  notes:           z.string().max(2000).nullable().optional(),
}
const validDates = (a: { validFrom?: Date | null; validUntil?: Date | null }) =>
  !a.validFrom || !a.validUntil || a.validFrom <= a.validUntil
const DATE_MSG = { message: 'The agreement ends before it starts', path: ['validUntil'] }

async function checkJournals(prisma: any, tenantId: string, ids: string[]) {
  if (!ids.length) return
  const n = await prisma.publication.count({ where: { id: { in: ids }, tenantId } })
  if (n !== new Set(ids).size) throw new TRPCError({ code: 'NOT_FOUND', message: 'Journal not found' })
}

function uniqueAgreement(name: string) {
  return (err: unknown): never => {
    if ((err as { code?: string }).code === 'P2002')
      throw new TRPCError({ code: 'CONFLICT', message: `An agreement called "${name}" already exists` })
    throw err
  }
}

export const financeRouter = router({
  // Accepted-and-later articles (the ones an APC applies to), plus anything
  // already invoiced or waived, with the invoicing state.
  invoices: financeProcedure
    .input(z.object({ publicationId: z.string().uuid().optional() }))
    .query(async ({ ctx, input }) => {
      return ctx.prisma.submission.findMany({
        where: {
          tenantId: ctx.user.tenantId,
          ...(input.publicationId ? { publicationId: input.publicationId } : {}),
          OR: [
            { apcReport: { not: Prisma.AnyNull } },
            { apcWaivedAt: { not: null } },
            { status: { in: ['ACCEPTED', 'COPY_EDITING', 'ARTWORK_PROCESSING', 'TYPESETTING', 'PROOF_REVIEW', 'APPROVED', 'PUBLISHED'] } },
          ],
        },
        select: {
          id: true, title: true, status: true, doi: true,
          apcReport: true, apcWaivedAt: true, apcWaiverReason: true,
          apcWaivedBy: { select: { firstName: true, lastName: true } },
          author:      { select: { firstName: true, lastName: true, email: true, affiliation: true } },
          publication: { select: { id: true, title: true, apcAmountCents: true, apcCurrency: true } },
        },
        orderBy: { updatedAt: 'desc' },
        take: 500,
      })
    }),

  waive: financeProcedure
    .input(z.object({ submissionId: z.string().uuid(), reason: z.string().trim().min(3).max(500) }))
    .mutation(async ({ ctx, input }) => {
      const sub = await ctx.prisma.submission.findFirst({
        where: { id: input.submissionId, tenantId: ctx.user.tenantId }, select: { id: true, apcReport: true },
      })
      if (!sub) throw new TRPCError({ code: 'NOT_FOUND' })
      // A mock invoice (X3) never reached anyone, so it doesn't block a waiver.
      if (BILLED.has(reportStatus(sub.apcReport)) && (sub.apcReport as { mode?: unknown } | null)?.mode !== 'mock')
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Already invoiced: void the invoice in Stripe first' })
      return ctx.prisma.submission.update({
        where:  { id: sub.id },
        data:   { apcWaivedAt: new Date(), apcWaiverReason: input.reason, apcWaivedById: ctx.user.id },
        select: { id: true, apcWaivedAt: true, apcWaiverReason: true },
      })
    }),

  unwaive: financeProcedure
    .input(z.object({ submissionId: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      const sub = await ctx.prisma.submission.findFirst({
        where: { id: input.submissionId, tenantId: ctx.user.tenantId }, select: { id: true, apcReport: true },
      })
      if (!sub) throw new TRPCError({ code: 'NOT_FOUND' })
      const botSkipped = reportStatus(sub.apcReport) === 'waived'
      const updated = await ctx.prisma.submission.update({
        where: { id: sub.id },
        data:  {
          apcWaivedAt: null, apcWaiverReason: null, apcWaivedById: null,
          ...(botSkipped ? { apcReport: Prisma.DbNull } : {}),
        },
        select: { id: true, apcWaivedAt: true },
      })
      // The invoicing bot already ran and skipped because of the waiver:
      // run it again so the article is billed.
      if (botSkipped) {
        await ctx.queues[QUEUES.APC].add('apc-invoice', { type: 'APC_INVOICE', submissionId: sub.id })
      }
      return { ...updated, invoiceQueued: botSkipped }
    }),

  agreements: financeProcedure.query(async ({ ctx }) => {
    return ctx.prisma.institutionalAgreement.findMany({
      where:   { tenantId: ctx.user.tenantId },
      include: { publications: { select: { id: true, title: true } } },
      orderBy: { name: 'asc' },
    })
  }),

  createAgreement: financeProcedure
    .input(z.object({ ...agreementFields, publicationIds: z.array(z.string().uuid()).max(500).default([]) })
      .refine(validDates, DATE_MSG))
    .mutation(async ({ ctx, input }) => {
      const { publicationIds, ...data } = input
      await checkJournals(ctx.prisma, ctx.user.tenantId, publicationIds)
      return ctx.prisma.institutionalAgreement.create({
        data: {
          ...data, tenantId: ctx.user.tenantId, emailDomains: [...new Set(data.emailDomains)],
          publications: { connect: publicationIds.map(id => ({ id })) },
        },
      }).catch(uniqueAgreement(input.name))
    }),

  updateAgreement: financeProcedure
    .input(z.object({
      id: z.string().uuid(), ...agreementFields,
      publicationIds: z.array(z.string().uuid()).max(500).optional(),
    }).refine(validDates, DATE_MSG))
    .mutation(async ({ ctx, input }) => {
      const existing = await ctx.prisma.institutionalAgreement.findFirst({
        where: { id: input.id, tenantId: ctx.user.tenantId }, select: { id: true },
      })
      if (!existing) throw new TRPCError({ code: 'NOT_FOUND' })
      const { id, publicationIds, ...data } = input
      if (publicationIds) await checkJournals(ctx.prisma, ctx.user.tenantId, publicationIds)
      return ctx.prisma.institutionalAgreement.update({
        where: { id },
        data:  {
          ...data, emailDomains: [...new Set(data.emailDomains)],
          ...(publicationIds ? { publications: { set: publicationIds.map(pid => ({ id: pid })) } } : {}),
        },
      }).catch(uniqueAgreement(input.name))
    }),

  deleteAgreement: financeProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      const n = await ctx.prisma.institutionalAgreement.deleteMany({ where: { id: input.id, tenantId: ctx.user.tenantId } })
      if (!n.count) throw new TRPCError({ code: 'NOT_FOUND' })
      return { deleted: true }
    }),

  journals: financeProcedure.query(async ({ ctx }) => {
    return ctx.prisma.publication.findMany({
      where:   { tenantId: ctx.user.tenantId, status: 'ACTIVE' },
      select:  { id: true, title: true, apcAmountCents: true, apcCurrency: true },
      orderBy: { title: 'asc' },
    })
  }),

  // null amount = the journal charges no APC.
  setJournalApc: financeProcedure
    .input(z.object({
      publicationId: z.string().uuid(),
      amount:        z.number().min(0).max(100000).nullable(),
      currency:      z.string().length(3).toLowerCase().optional(),
    }))
    .mutation(async ({ ctx, input }) => {
      const pub = await ctx.prisma.publication.findFirst({
        where: { id: input.publicationId, tenantId: ctx.user.tenantId }, select: { id: true },
      })
      if (!pub) throw new TRPCError({ code: 'NOT_FOUND' })
      return ctx.prisma.publication.update({
        where:  { id: pub.id },
        data:   {
          apcAmountCents: input.amount === null ? null : Math.round(input.amount * 100),
          ...(input.currency ? { apcCurrency: input.currency } : {}),
        },
        select: { id: true, apcAmountCents: true, apcCurrency: true },
      })
    }),
})
