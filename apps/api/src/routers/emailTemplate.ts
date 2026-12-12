import { z } from 'zod'
import { TRPCError } from '@trpc/server'
import { EMAIL_TEMPLATES, EMAIL_TEMPLATE_KEYS, SUBJECT_MAX, BODY_MAX, validateEmailTemplate } from '@pubflow/types'
import { router, setupProcedure } from '../trpc/procedures.js'
import { assertScope, journalChain, scopeWhere } from '../lib/production-scope.js'

// Email wording per organisation, publisher or journal (L5). The built-in
// wording lives in @pubflow/types; a row here replaces it for its scope and
// everything below it, unless something more specific has its own. Managed
// by the production setup roles, like the rest of a journal's setup.

const Scope = z.object({
  publicationId: z.string().uuid().optional(),
  publisherId:   z.string().uuid().optional(),
})
const Key = z.enum(EMAIL_TEMPLATE_KEYS)

export const emailTemplateRouter = router({
  // Every email with its default wording and variables, plus the custom
  // wording that applies from here (the journal's, its publisher's and the
  // organisation's; for a publisher, its own and the organisation's).
  list: setupProcedure
    .input(Scope.default({}))
    .query(async ({ ctx, input }) => {
      const { user, prisma } = ctx
      await assertScope(prisma, user.tenantId, input)
      let OR: object[]
      if (input.publicationId) OR = (await journalChain(prisma, user.tenantId, input.publicationId)).OR
      else if (input.publisherId) OR = [{ publisherId: input.publisherId, publicationId: null }, { publisherId: null, publicationId: null }]
      else OR = [{ publisherId: null, publicationId: null }]
      const custom = await prisma.emailTemplate.findMany({
        where: { tenantId: user.tenantId, OR },
        select: { id: true, key: true, subject: true, body: true, publisherId: true, publicationId: true, updatedAt: true },
      })
      return { templates: EMAIL_TEMPLATE_KEYS.map(k => EMAIL_TEMPLATES[k]), custom }
    }),

  save: setupProcedure
    .input(Scope.extend({
      key:     Key,
      subject: z.string().max(SUBJECT_MAX),
      body:    z.string().max(BODY_MAX),
    }))
    .mutation(async ({ ctx, input }) => {
      const { user, prisma } = ctx
      await assertScope(prisma, user.tenantId, input)
      const problems = validateEmailTemplate(input.key, input.subject, input.body)
      if (problems.length) throw new TRPCError({ code: 'BAD_REQUEST', message: problems.join(' ') })
      const where = { tenantId: user.tenantId, key: input.key, ...scopeWhere(input) }
      const data = { subject: input.subject.trim(), body: input.body.replace(/\r\n?/g, '\n').trim(), updatedById: user.id }
      try {
        return await prisma.$transaction(async (tx) => {
          const existing = await tx.emailTemplate.findFirst({ where, select: { id: true } })
          return existing
            ? tx.emailTemplate.update({ where: { id: existing.id }, data })
            : tx.emailTemplate.create({ data: { ...where, ...data } })
        })
      } catch (err) {
        // Two people saving the same email at once: the unique index on the
        // scope stops the second copy.
        if ((err as { code?: string }).code === 'P2002')
          throw new TRPCError({ code: 'CONFLICT', message: 'Someone else saved this email just now. Reload and try again.' })
        throw err
      }
    }),

  // Back to the wording from the level above (or the built-in one).
  reset: setupProcedure
    .input(Scope.extend({ key: Key }))
    .mutation(async ({ ctx, input }) => {
      const { user, prisma } = ctx
      await assertScope(prisma, user.tenantId, input)
      const { count } = await prisma.emailTemplate.deleteMany({
        where: { tenantId: user.tenantId, key: input.key, ...scopeWhere(input) },
      })
      return { removed: count }
    }),
})
