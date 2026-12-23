import { z } from 'zod'
import { TRPCError } from '@trpc/server'
import {
  INTEGRATION_KEYS, INTEGRATION_SERVICES, adapterBlocked, adapterMode, isAuditViewer, missingCredentials,
  type AdapterChoice, type IntegrationKey,
} from '@pubflow/types'
import { router, protectedProcedure, workflowProcedure } from '../trpc/procedures.js'
import { prisma as rootPrisma } from '../lib/prisma.js'

// Outside services (X3): which implementation each service uses for this
// organisation (live, test system, mock or off), and every call made, shown
// on the article or issue it concerns. Credential values never leave the
// server: only the names of missing settings do.

const adminProcedure = protectedProcedure.use(({ ctx, next }) => {
  if (!isAuditViewer(ctx.user.role))
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Outside services are for organisation admins and the editor-in-chief' })
  return next({ ctx })
})

export type ServiceStatus = {
  key: IntegrationKey
  name: string
  usedBy: string[]
  mode: AdapterChoice
  built: string[]
  hasSandbox: boolean
  pending: string | null
  /** Set up through the organisation's own settings rather than the server. */
  viaSettings: boolean
  missing: string[]
  /** Set up, but can't run in this environment, and why. */
  blocked: string | null
  last30: { succeeded: number; failed: number; pending: number }
}

export type CallRow = {
  id: string
  service: string
  serviceName: string
  mode: string
  operation: string
  subjectType: string
  status: string
  attempts: number
  externalRef: string | null
  error: string | null
  createdAt: Date
  finishedAt: Date | null
  /** A DOI deposit's DOIs and the pages they point at. */
  registered?: Array<{ doi: string; resourceUrl: string }>
}

export const integrationRouter = router({
  services: adminProcedure.query(async ({ ctx }): Promise<ServiceStatus[]> => {
    const [tenant, settings] = await Promise.all([
      rootPrisma.tenant.findUnique({ where: { id: ctx.user.tenantId }, select: { slug: true } }),
      rootPrisma.tenantSettings.findUnique({ where: { tenantId: ctx.user.tenantId } }),
    ])
    // Services whose login can also live in the organisation's settings.
    const viaSettings: Partial<Record<IntegrationKey, boolean>> = {
      crossref: Boolean(settings?.crossrefLoginId && settings.crossrefLoginPassword),
      pmc: Boolean(settings?.pmcFtpHost && settings.pmcFtpUsername && settings.pmcFtpPassword),
      print: Boolean(settings?.luluClientKey && settings.luluClientSecret && settings.luluPodPackageId),
    }
    const since = new Date(Date.now() - 30 * 24 * 3600 * 1000)
    const counts = await rootPrisma.integrationCall.groupBy({
      by: ['service', 'status'], where: { tenantId: ctx.user.tenantId, createdAt: { gte: since } }, _count: { _all: true },
    })
    // Emails aren't recorded as calls (one per email would bury each
    // article's calls); each email job is in the audit trail instead.
    const emails = await rootPrisma.auditEvent.groupBy({
      by: ['ok'], where: { tenantId: ctx.user.tenantId, tool: 'notification/NOTIFICATION', createdAt: { gte: since } }, _count: { _all: true },
    })
    const sent = (ok: boolean) => emails.filter(e => e.ok === ok).reduce((a, e) => a + e._count._all, 0)
    return INTEGRATION_KEYS.map(key => {
      const svc = INTEGRATION_SERVICES[key]
      const missing = viaSettings[key] ? [] : missingCredentials(key)
      const n = (s: string) => counts.filter(c => c.service === key && c.status === s).reduce((a, c) => a + c._count._all, 0)
      const mode = adapterMode(key, { tenantSlug: tenant?.slug, configured: missing.length === 0 })
      return {
        key, name: svc.name, usedBy: [...svc.usedBy], hasSandbox: svc.hasSandbox, built: [...svc.built],
        pending: 'pending' in svc ? svc.pending : null,
        mode, blocked: adapterBlocked(key, mode),
        viaSettings: Boolean(viaSettings[key]), missing,
        last30: key === 'email'
          ? { succeeded: sent(true), failed: sent(false), pending: 0 }
          : { succeeded: n('SUCCEEDED'), failed: n('FAILED'), pending: n('PENDING') + n('RETRYING') },
      }
    })
  }),

  /** Calls about one article (including its issue's) or one issue. */
  forSubject: workflowProcedure
    .input(z.union([z.object({ submissionId: z.string().uuid() }), z.object({ issueId: z.string().uuid() })]))
    .query(async ({ ctx, input }): Promise<CallRow[]> => {
      let or: Array<Record<string, unknown>>
      let doi: string | null = null
      if ('submissionId' in input) {
        // The scoped client: a vendor sees only articles assigned to it.
        const sub = await ctx.prisma.submission.findFirst({ where: { id: input.submissionId, tenantId: ctx.user.tenantId }, select: { id: true, issueId: true, doi: true } })
        if (!sub) throw new TRPCError({ code: 'NOT_FOUND' })
        or = [{ submissionId: sub.id }, ...(sub.issueId ? [{ subjectType: 'issue', subjectId: sub.issueId }] : [])]
        doi = sub.doi
      } else {
        const issue = await ctx.prisma.issue.findFirst({ where: { id: input.issueId, publication: { tenantId: ctx.user.tenantId } }, select: { id: true } })
        if (!issue) throw new TRPCError({ code: 'NOT_FOUND' })
        or = [{ subjectType: 'issue', subjectId: issue.id }]
      }
      const rows = await rootPrisma.integrationCall.findMany({
        where: { tenantId: ctx.user.tenantId, OR: or },
        orderBy: { createdAt: 'desc' }, take: 100,
        select: { id: true, service: true, mode: true, operation: true, subjectType: true, status: true, attempts: true, externalRef: true, error: true, createdAt: true, finishedAt: true, request: true },
      })
      return rows.map(({ request, ...r }) => {
        // OBS-28: the DOIs a deposit registered and where each points (on
        // an article's page, only that article's).
        const articles = ((request as { articles?: Array<{ doi: string; resourceUrl: string }> } | null)?.articles ?? [])
          .filter(a => !doi || a.doi === doi)
        return { ...r, serviceName: INTEGRATION_SERVICES[r.service as IntegrationKey]?.name ?? r.service, registered: articles }
      })
    }),
})
