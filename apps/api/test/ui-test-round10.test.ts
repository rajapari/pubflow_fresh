// UI test round 10 (2026-12-23): OBS-46 (decisions offered past the
// revision-round limit) and OBS-40 reopened (the first master build at
// typesetting made files nobody asked for).
import { randomUUID } from 'node:crypto'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { MAX_REVISION_ROUNDS, QUEUES, decisionsAt, workflowFor } from '@pubflow/types'
import { prisma } from '../src/lib/prisma.js'
import { dispatchStageBots } from '../src/lib/bot-dispatch.js'
import { getQueues, makeCaller, registerTestFileForCleanup } from './caller.js'
import { createProofFixture, type ApiFixture } from './fixtures.js'

let fx: ApiFixture
let production: ReturnType<typeof makeCaller>
const teardownSharedConnections = registerTestFileForCleanup()

beforeAll(async () => {
  fx = await createProofFixture('round10')
  const u = await prisma.user.create({
    data: { tenantId: fx.tenantId, keycloakId: `kc-r10-${randomUUID()}`, email: `prod-${randomUUID().slice(0, 8)}@test.local`, role: 'PRODUCTION_EDITOR' },
  })
  production = makeCaller({ id: u.id, tenantId: fx.tenantId, role: 'PRODUCTION_EDITOR' })
})
afterAll(async () => {
  await fx.cleanup()
  await teardownSharedConnections()
})

describe('OBS-46: the revision-round limit in the decision list', () => {
  const journal = workflowFor('journal-article')
  it('offers revisions until the rounds are used up, then only final decisions', () => {
    expect(decisionsAt(journal, 'REVISED', MAX_REVISION_ROUNDS - 1)).toEqual(expect.arrayContaining(['MINOR_REVISION', 'MAJOR_REVISION']))
    const last = decisionsAt(journal, 'REVISED', MAX_REVISION_ROUNDS)
    expect(last).not.toContain('MINOR_REVISION')
    expect(last).not.toContain('MAJOR_REVISION')
    expect(last).toContain('ACCEPT')
    // Without a round, the stage alone decides (as before).
    expect(decisionsAt(journal, 'REVISED')).toContain('MAJOR_REVISION')
    // After the last round: accept or reject, nothing else.
    expect(last.sort()).toEqual(['ACCEPT', 'REJECT'])
  })

  it('offers a desk reject only before review', () => {
    expect(decisionsAt(journal, 'DESK_REVIEW')).toContain('DESK_REJECT')
    for (const status of ['PEER_REVIEW', 'REVISED']) expect(decisionsAt(journal, status)).not.toContain('DESK_REJECT')
  })
})

describe('OBS-40 reopened: the first master at typesetting', () => {
  const paper = () => prisma.submission.create({
    data: { tenantId: fx.tenantId, publicationId: fx.publicationId, authorId: fx.authorId, title: `Round 10 ${randomUUID().slice(0, 6)}`, status: 'TYPESETTING' },
  })

  it('is built without making any files', async () => {
    const sub = await paper()
    await dispatchStageBots(prisma, getQueues(), sub.id, 'TYPESETTING')
    const row = await prisma.contentMaster.findFirst({ where: { submissionId: sub.id } })
    expect(row).not.toBeNull()
    const jobs = await getQueues()[QUEUES.CONTENT].getJobs(['waiting', 'delayed', 'prioritized', 'active', 'completed', 'failed'], 0, 5000)
    const job = jobs.find(j => (j.data as { masterId?: string }).masterId === row!.id)
    expect((job?.data as { generate: string[] }).generate).toEqual([])
  })

  it('a file can’t be generated while the first master is still being built', async () => {
    const sub = await paper()
    await prisma.manuscript.create({
      data: { submissionId: sub.id, version: 1, isLatest: true, format: 'DOCX', minioKey: `${fx.tenantId}/${sub.id}/v1.docx`, minioPath: 'x', fileSizeBytes: 10, uploadedById: fx.authorId },
    })
    await prisma.contentMaster.create({ data: { submissionId: sub.id, kind: 'JATS', status: 'PROCESSING', source: 'manuscript' } })
    await expect(production.typesetting.triggerJob({ submissionId: sub.id, engine: 'LATEX', outputFormat: 'PDF_WEB' }))
      .rejects.toThrow(/being rebuilt|being built/)
  })
})
