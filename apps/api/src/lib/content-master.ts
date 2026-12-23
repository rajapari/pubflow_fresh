// Content masters (X1): queueing a build. The worker (processors/content.ts)
// does the conversion; this records the request so the page can show it.
import type { Queue } from 'bullmq'
import type { PrismaClient } from '@pubflow/db'
import { QUEUES, masterKindFor, masterFormat, mastersOpenAt, type MasterEditFormat, type MasterOutputFormat, type QueueName } from '@pubflow/types'

export async function queueMasterBuild(
  prisma: PrismaClient,
  queues: Record<QueueName, Queue>,
  submissionId: string,
  p: {
    action: 'build' | 'edit' | 'artwork'
    generate?: readonly MasterOutputFormat[]
    createdById?: string | null
    editMinioKey?: string
    editFormat?: MasterEditFormat
    note?: string | null
  },
) {
  const sub = await prisma.submission.findUniqueOrThrow({ where: { id: submissionId }, select: { workflowKey: true } })
  const kind = masterKindFor(sub.workflowKey)
  if (!kind) throw new Error('This kind of work has no text of its own')
  const row = await prisma.contentMaster.create({
    data: {
      submissionId, kind: masterFormat(kind), status: 'QUEUED',
      source: p.action === 'edit' ? 'edit' : p.action === 'artwork' ? 'artwork' : kind === 'assembled' ? 'assembled' : 'manuscript',
      createdById: p.createdById ?? null, note: p.note ?? null,
    },
  })
  await queues[QUEUES.CONTENT].add('content-master', {
    type: 'CONTENT', submissionId, masterId: row.id, action: p.action,
    ...(p.editMinioKey ? { editMinioKey: p.editMinioKey, editFormat: p.editFormat } : {}),
    generate: [...(p.generate ?? [])],
    ...(p.createdById ? { requestedById: p.createdById } : {}),
  }, { attempts: 2, backoff: { type: 'exponential', delay: 10_000 } })
  return row
}

/** F0: after a figure is approved, or its label, caption or alt text
 *  changes, put the approved artwork into the master in use (keeping its
 *  text). Only once the paper has a master and it is open to change; before
 *  that, the first build at typesetting takes the artwork anyway. Returns
 *  whether a rebuild was queued. */
export async function refreshArtwork(
  prisma: PrismaClient, queues: Record<QueueName, Queue>, submissionId: string, userId: string, note: string,
): Promise<boolean> {
  const sub = await prisma.submission.findUnique({ where: { id: submissionId }, select: { workflowKey: true, status: true } })
  if (!sub) return false
  const kind = masterKindFor(sub.workflowKey)
  if (!kind || kind === 'assembled' || !mastersOpenAt(sub.workflowKey, sub.status)) return false
  const current = await prisma.contentMaster.findFirst({ where: { submissionId, isLatest: true, status: 'COMPLETED' }, select: { id: true } })
  if (!current) return false
  await queueMasterBuild(prisma, queues, submissionId, { action: 'artwork', generate: [], createdById: userId, note })
  return true
}

/** A build is under way or done: nothing to start on arrival at the stage. */
export async function hasMaster(prisma: PrismaClient, submissionId: string) {
  return !!(await prisma.contentMaster.findFirst({
    where: { submissionId, status: { in: ['QUEUED', 'PROCESSING', 'COMPLETED'] } }, select: { id: true },
  }))
}
