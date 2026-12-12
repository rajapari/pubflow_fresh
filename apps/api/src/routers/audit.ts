import { z } from 'zod'
import { TRPCError } from '@trpc/server'
import type { Prisma } from '@pubflow/db'
import { isAuditViewer } from '@pubflow/types'
import { router, protectedProcedure } from '../trpc/procedures.js'
import { prisma as rootPrisma } from '../lib/prisma.js'
import { coAuthoredSubmissionIds } from '../lib/access-scope.js'

// Audit trail (X7) for the organisation's admins: who or what did what,
// filterable by article, kind of actor and date, and exportable as CSV.
// Reads use the unscoped client but are always pinned to the caller's
// organisation.

const auditProcedure = protectedProcedure.use(({ ctx, next }) => {
  if (!isAuditViewer(ctx.user.role))
    throw new TRPCError({ code: 'FORBIDDEN', message: 'The audit trail is for organisation admins and the editor-in-chief' })
  return next({ ctx })
})

const Filters = z.object({
  submissionId: z.string().uuid().optional(),
  actorType:    z.enum(['USER', 'TOOL']).optional(),
  failedOnly:   z.boolean().optional(),
  search:       z.string().trim().max(100).optional(),
  from:         z.coerce.date().optional(),
  to:           z.coerce.date().optional(),
})
type Filters = z.infer<typeof Filters>

type Viewer = { id: string; tenantId: string; email: string }

// An editor who wrote or co-wrote a paper never learns who reviewed it
// (lib/submission-access.ts); the trail names reviewers, so it leaves out
// the viewer's own papers entirely.
async function where(viewer: Viewer, f: Filters): Promise<Prisma.AuditEventWhereInput> {
  const own = [
    ...(await rootPrisma.submission.findMany({ where: { tenantId: viewer.tenantId, authorId: viewer.id }, select: { id: true } })).map(s => s.id),
    ...(await coAuthoredSubmissionIds(rootPrisma, viewer.tenantId, viewer.email)),
  ]
  const and: Prisma.AuditEventWhereInput[] = [{ tenantId: viewer.tenantId }]
  if (own.length) and.push({ OR: [{ submissionId: null }, { submissionId: { notIn: own } }] })
  if (f.submissionId) and.push({ submissionId: f.submissionId })
  if (f.actorType) and.push({ actorType: f.actorType })
  if (f.failedOnly) and.push({ ok: false })
  if (f.from) and.push({ createdAt: { gte: f.from } })
  if (f.to) and.push({ createdAt: { lte: f.to } })
  if (f.search) {
    const q = { contains: f.search, mode: 'insensitive' as const }
    and.push({ OR: [{ action: q }, { actorEmail: q }, { tool: q }, { error: q }] })
  }
  return { AND: and }
}

const csvCell = (v: unknown) => {
  const s = v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v)
  // Quote everything; a leading = + - @ would run as a formula in a spreadsheet.
  return `"${(/^[=+\-@\t\r]/.test(s) ? `'${s}` : s).replace(/"/g, '""')}"`
}

export const EXPORT_LIMIT = 50_000

/** One event as the audit page shows it (plain types keep the client's
 *  inferred types shallow). */
export type AuditRow = {
  id: string; createdAt: Date; actorType: 'USER' | 'TOOL'
  actorEmail: string | null; actorRole: string | null; tool: string | null; toolVersion: string | null
  action: string; ok: boolean; error: string | null
  submissionId: string | null; submissionTitle: string | null
  ids: Record<string, string | string[]>; details: Record<string, string | number | boolean>
}

export const auditRouter = router({
  list: auditProcedure
    .input(Filters.extend({
      cursor: z.string().uuid().optional(),
      limit:  z.number().int().min(1).max(200).default(50),
    }))
    .query(async ({ ctx, input }) => {
      const rows = await rootPrisma.auditEvent.findMany({
        where: await where(ctx.user, input),
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: input.limit + 1,
        ...(input.cursor ? { cursor: { id: input.cursor }, skip: 1 } : {}),
      })
      const more = rows.length > input.limit
      const events = more ? rows.slice(0, input.limit) : rows
      // Article titles for the events that have one (same organisation only).
      const subIds = [...new Set(events.map(e => e.submissionId).filter((x): x is string => !!x))]
      const subs = subIds.length
        ? await rootPrisma.submission.findMany({ where: { id: { in: subIds }, tenantId: ctx.user.tenantId }, select: { id: true, title: true } })
        : []
      const titles = Object.fromEntries(subs.map(s => [s.id, s.title]))
      const out: AuditRow[] = events.map(e => ({
        id: e.id, createdAt: e.createdAt, actorType: e.actorType,
        actorEmail: e.actorEmail, actorRole: e.actorRole, tool: e.tool, toolVersion: e.toolVersion,
        action: e.action, ok: e.ok, error: e.error,
        submissionId: e.submissionId, submissionTitle: e.submissionId ? titles[e.submissionId] ?? null : null,
        ids: (e.ids ?? {}) as AuditRow['ids'], details: (e.details ?? {}) as AuditRow['details'],
      }))
      return { events: out, nextCursor: more ? events[events.length - 1]!.id : null as string | null }
    }),

  // A mutation, so that exporting the trail is itself in the trail.
  exportCsv: auditProcedure
    .input(Filters)
    .mutation(async ({ ctx, input }) => {
      const rows = await rootPrisma.auditEvent.findMany({
        where: await where(ctx.user, input),
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: EXPORT_LIMIT + 1,
      })
      const header = ['time', 'actor_type', 'person', 'role', 'tool', 'tool_version', 'action', 'ok', 'error', 'submission_id', 'ids', 'details']
      const lines = rows.slice(0, EXPORT_LIMIT).map(r => [
        r.createdAt.toISOString(), r.actorType, r.actorEmail, r.actorRole, r.tool, r.toolVersion,
        r.action, r.ok ? 'yes' : 'no', r.error, r.submissionId, r.ids, r.details,
      ].map(csvCell).join(','))
      return {
        csv: [header.join(','), ...lines].join('\r\n') + '\r\n',
        rows: lines.length,
        truncated: rows.length > EXPORT_LIMIT,
      }
    }),
})
