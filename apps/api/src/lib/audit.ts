// Audit trail (X7), API side: every mutation a signed-in person makes is
// recorded — who, in which role, which procedure, the ids it was about, the
// short choices made, and whether it worked. Written with the unscoped
// client (a vendor's scoped client would hide rows it can't read) and never
// allowed to fail the request.
import { auditIds, auditDetails, auditScope, type AuditDb } from '@pubflow/types'
import { prisma } from './prisma.js'

type Actor = { id: string; tenantId: string; email: string; role: string }

export async function auditMutation(p: {
  user: Actor
  path: string
  input: unknown
  ok: boolean
  data?: unknown
  error?: { code?: string; message?: string }
}): Promise<void> {
  try {
    const ids = auditIds(p.input)
    // What the action created (e.g. a new manuscript version), when it says.
    const created = p.ok && p.data && typeof p.data === 'object' && !Array.isArray(p.data)
      ? (p.data as { id?: unknown }).id : undefined
    if (typeof created === 'string' && created !== ids['id']) ids['resultId'] = created
    const placed = Object.keys(ids).length ? await auditScope(prisma as unknown as AuditDb, ids, p.path) : null
    // A person only ever acts inside their own organisation; an id from
    // another one (refused by the procedure) doesn't move the event there.
    const submissionId = placed?.tenantId === p.user.tenantId ? placed.submissionId : null
    await prisma.auditEvent.create({
      data: {
        tenantId: p.user.tenantId,
        submissionId,
        actorType: 'USER',
        actorId: p.user.id,
        actorEmail: p.user.email,
        actorRole: p.user.role,
        action: p.path,
        ok: p.ok,
        error: p.ok ? null : `${p.error?.code ?? 'ERROR'}: ${(p.error?.message ?? '').slice(0, 300)}`,
        ids,
        details: auditDetails(p.input),
      },
    })
  } catch (err) {
    console.error(`[audit] could not record ${p.path}:`, err)
  }
}

/** For routes outside tRPC (the editor's save, provider webhooks). */
export async function auditEvent(e: {
  submissionId: string
  action: string
  ids?: Record<string, string>
  details?: Record<string, string | number | boolean>
  ok?: boolean
  error?: string
  /** A person: their id (looked up for email and role). */
  userId?: string | null
  /** Or an outside service. */
  tool?: string
}): Promise<void> {
  try {
    const sub = await prisma.submission.findUnique({ where: { id: e.submissionId }, select: { tenantId: true } })
    if (!sub) return
    const user = e.userId
      ? await prisma.user.findFirst({ where: { id: e.userId, tenantId: sub.tenantId }, select: { id: true, email: true, role: true } })
      : null
    await prisma.auditEvent.create({
      data: {
        tenantId: sub.tenantId,
        submissionId: e.submissionId,
        actorType: user || !e.tool ? 'USER' : 'TOOL',
        actorId: user?.id ?? null,
        actorEmail: user?.email ?? null,
        actorRole: user?.role ?? null,
        tool: user ? null : (e.tool ?? null),
        action: e.action,
        ok: e.ok ?? true,
        error: e.error ?? null,
        ids: e.ids ?? {},
        details: e.details ?? {},
      },
    })
  } catch (err) {
    console.error(`[audit] could not record ${e.action}:`, err)
  }
}
