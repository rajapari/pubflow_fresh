// Audit trail (X7), worker side: every job a tool runs is recorded with the
// tool (queue and job type), the version that ran, the article it was about
// and whether it worked. A failure is recorded once, when BullMQ has no
// retries left; recording never changes the job's own outcome.
import type { Job } from 'bullmq'
import { auditIds, auditDetails, auditScope, type AuditDb } from '@pubflow/types'
import { prisma } from './prisma.js'

/** Set BUILD_VERSION (e.g. the git commit) in each deployment; X2's tool
 *  manifests will add per-tool versions. */
export const WORKER_VERSION = process.env.BUILD_VERSION || 'dev'

export async function recordJob(queue: string, job: Pick<Job, 'name' | 'data'>, ok: boolean, result?: unknown, err?: unknown): Promise<void> {
  try {
    const data = (job.data ?? {}) as Record<string, unknown>
    // An email job keeps what it is about one level down (job.data.data):
    // without it, emails were recorded with no organisation and appeared
    // in nobody's audit log or outside-services count.
    const inner = data['data'] && typeof data['data'] === 'object' && !Array.isArray(data['data']) ? data['data'] as Record<string, unknown> : {}
    const ids = { ...auditIds(inner), ...auditIds(data) }
    delete ids['id'] // a job's own `id` field names nothing we can place
    const created = result && typeof result === 'object' && !Array.isArray(result) ? (result as { id?: unknown }).id : undefined
    if (typeof created === 'string') ids['resultId'] = created
    const placed = await auditScope(prisma as unknown as AuditDb, ids)
    const type = typeof data['type'] === 'string' ? data['type'] : job.name
    const details: Record<string, string | number | boolean> = { ...auditDetails(data), job: job.name }
    if (typeof data['template'] === 'string') details['template'] = data['template']
    if (Array.isArray(data['to'])) details['recipients'] = data['to'].length
    await prisma.auditEvent.create({
      data: {
        tenantId: placed.tenantId ?? (typeof data['tenantId'] === 'string' ? await tenantOrNull(data['tenantId']) : null),
        submissionId: placed.submissionId,
        actorType: 'TOOL',
        tool: `${queue}/${type}`,
        toolVersion: WORKER_VERSION,
        action: 'job',
        ok,
        error: ok ? null : String((err as Error)?.message ?? err).slice(0, 500),
        ids,
        details,
      },
    })
  } catch (e) {
    console.error(`[audit] could not record ${queue} job ${job.name}:`, e)
  }
}

async function tenantOrNull(id: string): Promise<string | null> {
  const t = await prisma.tenant.findUnique({ where: { id }, select: { id: true } }).catch(() => null)
  return t?.id ?? null
}

/** Wraps a queue's processor so every job it runs is recorded. */
export function audited<R>(queue: string, processor: (job: Job) => Promise<R>): (job: Job) => Promise<R> {
  return async (job: Job) => {
    let result: R
    try {
      result = await processor(job)
    } catch (err) {
      const lastTry = (job.attemptsMade ?? 0) + 1 >= (job.opts?.attempts ?? 1)
      if (lastTry) await recordJob(queue, job, false, undefined, err)
      throw err
    }
    await recordJob(queue, job, true, result)
    return result
  }
}
