// What each book or publisher-level role works on (X5): a publisher, a
// series, a book or a chapter. The editor-in-chief (and super admin) assign
// any of them; a role may also assign the roles its rule lists, within its
// own reach (a publisher manager across their publisher, a volume editor
// the chapter authors of their volume, a project editor the indexer and
// cover designer of their book). A person's access follows from these rows
// through the scoped database client (lib/access-scope.ts).
import { z } from 'zod'
import { TRPCError } from '@trpc/server'
import type { PrismaClient } from '@pubflow/db'
import {
  BOOK_WORKFLOW_KEYS, ROLE_RULES, hasMinRole, isBookRole, workflowFor,
  type AuthUser, type BookRole, type RoleScope,
} from '@pubflow/types'
import { router, protectedProcedure } from '../trpc/procedures.js'

const ScopeSchema = z.object({
  publisherId: z.string().uuid().optional(),
  publicationId: z.string().uuid().optional(),
  submissionId: z.string().uuid().optional(),
}).refine(s => [s.publisherId, s.publicationId, s.submissionId].filter(Boolean).length === 1,
  'Give exactly one of a publisher, a series or a book or chapter')

const isChief = (u: AuthUser) => hasMinRole(u.role, 'EDITOR_IN_CHIEF')

/** The roles this user may hand out. */
function assignable(u: AuthUser): readonly BookRole[] {
  if (isChief(u)) return Object.keys(ROLE_RULES) as BookRole[]
  return isBookRole(u.role) ? ROLE_RULES[u.role].assigns ?? [] : []
}

const SCOPE_WORDS: Record<RoleScope, string> = { publisher: 'a publisher', series: 'a series or book list', book: 'a book', chapter: 'a chapter or entry' }

/** Checks the target is the kind the role works on and lies within the
 *  assigner's reach (the scoped client finds only what they reach). */
async function checkTarget(
  prisma: PrismaClient, actor: AuthUser, role: BookRole, scope: z.infer<typeof ScopeSchema>,
): Promise<void> {
  const want = ROLE_RULES[role].scope
  const kind: RoleScope = scope.publisherId ? 'publisher' : scope.publicationId ? 'series' : 'book'
  const wrong = () => new TRPCError({ code: 'BAD_REQUEST', message: `A ${ROLE_RULES[role].label.toLowerCase()} is assigned to ${SCOPE_WORDS[want]}.` })
  if (scope.publisherId) {
    if (want !== 'publisher') throw wrong()
    const pubr = await prisma.publisher.findFirst({ where: { id: scope.publisherId, tenantId: actor.tenantId } })
    if (!pubr) throw new TRPCError({ code: 'NOT_FOUND', message: 'Publisher not found' })
    if (!isChief(actor)) {
      const own = await prisma.roleAssignment.findFirst({ where: { userId: actor.id, publisherId: scope.publisherId } })
      if (!own) throw new TRPCError({ code: 'FORBIDDEN', message: 'You can only assign people within your own publisher.' })
    }
    return
  }
  if (scope.publicationId) {
    if (want !== 'series') throw wrong()
    const pub = await prisma.publication.findFirst({ where: { id: scope.publicationId, tenantId: actor.tenantId }, select: { type: true } })
    if (!pub) throw new TRPCError({ code: 'NOT_FOUND', message: 'Series not found' })
    if (pub.type !== 'BOOK' && pub.type !== 'BOOK_SERIES')
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'Choose a book series or book list, not a journal.' })
    return
  }
  const sub = await prisma.submission.findFirst({
    where: { id: scope.submissionId!, tenantId: actor.tenantId }, select: { workflowKey: true },
  })
  if (!sub) throw new TRPCError({ code: 'NOT_FOUND', message: 'Book or chapter not found' })
  if (!(BOOK_WORKFLOW_KEYS as readonly string[]).includes(sub.workflowKey ?? ''))
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'Book roles are for books and their chapters, not journal articles.' })
  const isPart = Boolean(workflowFor(sub.workflowKey).childOnly)
  if (want === 'chapter' ? !isPart : want !== 'book' || isPart) throw wrong()
  void kind
}

const assignmentSelect = {
  id: true, createdAt: true, userId: true,
  user: { select: { id: true, email: true, firstName: true, lastName: true, role: true } },
  publisher: { select: { id: true, name: true } },
  publication: { select: { id: true, title: true, type: true } },
  submission: { select: { id: true, title: true, workflowKey: true, parentId: true } },
} as const

export const roleAssignmentRouter = router({
  /** The roles, as the settings page explains them. */
  rules: protectedProcedure.query(({ ctx }) => ({
    roles: Object.entries(ROLE_RULES).map(([key, r]) => ({ key, label: r.label, scope: r.scope, summary: r.summary })),
    assignable: assignable(ctx.user),
  })),

  /** People the caller may assign: those holding a role they may give. */
  people: protectedProcedure.query(({ ctx }) => {
    const roles = assignable(ctx.user)
    if (!roles.length) return []
    return ctx.prisma.user.findMany({
      where: { tenantId: ctx.user.tenantId, status: 'ACTIVE', role: { in: [...roles] } },
      select: { id: true, email: true, firstName: true, lastName: true, role: true },
      orderBy: [{ role: 'asc' }, { firstName: 'asc' }],
    })
  }),

  /** What the caller may assign people to, by kind. */
  targets: protectedProcedure.query(async ({ ctx }) => {
    if (!assignable(ctx.user).length) return { publishers: [], series: [], books: [], chapters: [] }
    const managed = isChief(ctx.user) ? null : (await ctx.prisma.roleAssignment.findMany({
      where: { userId: ctx.user.id, publisherId: { not: null } }, select: { publisherId: true },
    })).map(r => r.publisherId!)
    const [publishers, series, works] = await Promise.all([
      ctx.prisma.publisher.findMany({
        where: { tenantId: ctx.user.tenantId, ...(managed ? { id: { in: managed } } : {}) },
        select: { id: true, name: true }, orderBy: { name: 'asc' },
      }),
      ctx.prisma.publication.findMany({
        where: { tenantId: ctx.user.tenantId, type: { in: ['BOOK', 'BOOK_SERIES'] } },
        select: { id: true, title: true }, orderBy: { title: 'asc' },
      }),
      ctx.prisma.submission.findMany({
        where: { tenantId: ctx.user.tenantId, workflowKey: { in: [...BOOK_WORKFLOW_KEYS] } },
        select: { id: true, title: true, workflowKey: true, parentId: true }, orderBy: { createdAt: 'desc' }, take: 500,
      }),
    ])
    const part = (w: { workflowKey: string | null }) => Boolean(workflowFor(w.workflowKey).childOnly)
    return { publishers, series, books: works.filter(w => !part(w)), chapters: works.filter(part) }
  }),

  /** What the caller is assigned to. */
  mine: protectedProcedure.query(({ ctx }) =>
    ctx.prisma.roleAssignment.findMany({
      where: { userId: ctx.user.id, tenantId: ctx.user.tenantId },
      select: assignmentSelect, orderBy: { createdAt: 'desc' },
    })),

  /** Assignments the caller manages: everything for the chief, otherwise
   *  the roles they may assign, on what they reach. */
  list: protectedProcedure
    .input(z.object({ userId: z.string().uuid().optional() }).optional())
    .query(async ({ ctx, input }) => {
      const roles = assignable(ctx.user)
      if (!roles.length) throw new TRPCError({ code: 'FORBIDDEN', message: 'You do not assign book roles' })
      const rows = await ctx.prisma.roleAssignment.findMany({
        where: { tenantId: ctx.user.tenantId, ...(input?.userId ? { userId: input.userId } : {}), user: { role: { in: [...roles] } } },
        select: assignmentSelect, orderBy: { createdAt: 'desc' },
      })
      if (isChief(ctx.user)) return rows
      // Only those on works the caller reaches (the scoped client decides).
      const reachSubs = new Set((await ctx.prisma.submission.findMany({
        where: { id: { in: rows.map(r => r.submission?.id).filter((x): x is string => !!x) } }, select: { id: true },
      })).map(r => r.id))
      const reachPubs = new Set((await ctx.prisma.publication.findMany({
        where: { id: { in: rows.map(r => r.publication?.id).filter((x): x is string => !!x) } }, select: { id: true },
      })).map(r => r.id))
      const mine = new Set((await ctx.prisma.roleAssignment.findMany({
        where: { userId: ctx.user.id, publisherId: { not: null } }, select: { publisherId: true },
      })).map(r => r.publisherId))
      return rows.filter(r => (r.submission && reachSubs.has(r.submission.id)) || (r.publication && reachPubs.has(r.publication.id))
        || (r.publisher && mine.has(r.publisher.id)))
    }),

  assign: protectedProcedure
    .input(z.object({ userId: z.string().uuid() }).and(ScopeSchema))
    .mutation(async ({ ctx, input }) => {
      const target = await ctx.prisma.user.findFirst({
        where: { id: input.userId, tenantId: ctx.user.tenantId }, select: { id: true, role: true },
      })
      if (!target) throw new TRPCError({ code: 'NOT_FOUND', message: 'User not found' })
      if (!isBookRole(target.role))
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Give the person a book or publisher role first (Settings › Users).' })
      if (!assignable(ctx.user).includes(target.role))
        throw new TRPCError({ code: 'FORBIDDEN', message: `You cannot assign a ${ROLE_RULES[target.role].label.toLowerCase()}.` })
      const scope = { publisherId: input.publisherId, publicationId: input.publicationId, submissionId: input.submissionId }
      await checkTarget(ctx.prisma, ctx.user, target.role, scope)
      const where = {
        userId: target.id, publisherId: scope.publisherId ?? null, publicationId: scope.publicationId ?? null,
        submissionId: scope.submissionId ?? null,
      }
      const existing = await ctx.prisma.roleAssignment.findFirst({ where, select: { id: true } })
      if (existing) return existing
      return ctx.prisma.roleAssignment.create({
        data: { ...where, tenantId: ctx.user.tenantId, assignedById: ctx.user.id }, select: { id: true },
      })
    }),

  remove: protectedProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      const row = await ctx.prisma.roleAssignment.findFirst({
        where: { id: input.id, tenantId: ctx.user.tenantId },
        select: { id: true, publisherId: true, publicationId: true, submissionId: true, user: { select: { role: true } } },
      })
      if (!row) throw new TRPCError({ code: 'NOT_FOUND' })
      const role = row.user.role
      if (!isBookRole(role) || !assignable(ctx.user).includes(role)) throw new TRPCError({ code: 'FORBIDDEN' })
      await checkTarget(ctx.prisma, ctx.user, role, {
        publisherId: row.publisherId ?? undefined, publicationId: row.publicationId ?? undefined, submissionId: row.submissionId ?? undefined,
      })
      await ctx.prisma.roleAssignment.delete({ where: { id: row.id } })
      return { removed: true }
    }),
})
