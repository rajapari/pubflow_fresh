// Article alerts: anyone may ask to hear about a journal's new articles.
// Nothing is sent until they confirm from the email, and every alert has a
// way out. All public. Answers never reveal who is subscribed.
import { z } from 'zod'
import { randomBytes } from 'node:crypto'
import { TRPCError } from '@trpc/server'
import { QUEUES } from '@pubflow/types'
import { router, publicProcedure } from '../trpc/procedures.js'

const RESEND_AFTER_MS = 10 * 60_000
const MAX_NEW_PER_HOUR = 100 // per publisher: caps how much mail a script can make us send
const Token = z.object({ token: z.string().regex(/^[a-f0-9]{64}$/) })

export const alertsRouter = router({
  subscribe: publicProcedure
    .input(z.object({
      tenantSlug:    z.string(),
      publicationId: z.string().uuid(),
      email:         z.string().trim().toLowerCase().email().max(254),
      frequency:     z.enum(['DAILY', 'WEEKLY']).default('WEEKLY'),
    }))
    .mutation(async ({ ctx, input }) => {
      const pub = await ctx.prisma.publication.findFirst({
        where: { id: input.publicationId, status: 'ACTIVE', tenant: { slug: input.tenantSlug } },
        select: { id: true, title: true, tenantId: true },
      })
      if (!pub) throw new TRPCError({ code: 'NOT_FOUND', message: 'Journal not found' })

      const key = { publicationId_email: { publicationId: pub.id, email: input.email } }
      const existing = await ctx.prisma.alertSubscription.findUnique({ where: key })
      const now = new Date()
      if (existing?.confirmedAt || (existing && now.getTime() - existing.requestedAt.getTime() < RESEND_AFTER_MS))
        return { ok: true }
      const recent = await ctx.prisma.alertSubscription.count({
        where: { publication: { tenantId: pub.tenantId }, requestedAt: { gt: new Date(now.getTime() - 3_600_000) } },
      })
      if (recent >= MAX_NEW_PER_HOUR)
        throw new TRPCError({ code: 'TOO_MANY_REQUESTS', message: 'Too many sign-ups just now. Please try again later.' })

      const token = existing?.token ?? randomBytes(32).toString('hex')
      await ctx.prisma.alertSubscription.upsert({
        where: key,
        create: { publicationId: pub.id, email: input.email, frequency: input.frequency, token, requestedAt: now },
        update: { frequency: input.frequency, requestedAt: now },
      })
      await ctx.queues[QUEUES.NOTIFICATION].add(`alert-confirm-${randomBytes(6).toString('hex')}`, {
        type: 'NOTIFICATION', to: [input.email], template: 'ALERT_CONFIRM', data: { journal: pub.title, publicationId: pub.id, token },
      })
      return { ok: true }
    }),

  // Both are buttons on a page rather than plain links: mail scanners open
  // every link in an email.
  confirm: publicProcedure.input(Token).mutation(async ({ ctx, input }) => {
    const sub = await ctx.prisma.alertSubscription.findUnique({
      where: { token: input.token }, select: { id: true, confirmedAt: true, publication: { select: { title: true } } },
    })
    if (!sub) throw new TRPCError({ code: 'NOT_FOUND', message: 'This link has expired. Please sign up again.' })
    if (!sub.confirmedAt)
      await ctx.prisma.alertSubscription.update({ where: { id: sub.id }, data: { confirmedAt: new Date() } })
    return { journal: sub.publication.title }
  }),

  unsubscribe: publicProcedure.input(Token).mutation(async ({ ctx, input }) => {
    // The address goes too; nothing is kept. Doing it twice is fine.
    await ctx.prisma.alertSubscription.deleteMany({ where: { token: input.token } })
    return { ok: true }
  }),
})
