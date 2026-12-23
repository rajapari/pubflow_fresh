// UI test round 12 (2026-12-24): what Desk Review offers (an open question
// from round 4), OBS-49 (production staff could read the author's response to
// reviewers, which quotes the reviews).
import { randomUUID } from 'node:crypto'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { QUEUES, decisionsAt, workflowFor } from '@pubflow/types'
import { prisma } from '../src/lib/prisma.js'
import { getQueues, makeCaller, registerTestFileForCleanup } from './caller.js'
import { createProofFixture, type ApiFixture } from './fixtures.js'

let fx: ApiFixture
let chief: ReturnType<typeof makeCaller>
let section: ReturnType<typeof makeCaller>
const teardownSharedConnections = registerTestFileForCleanup()

beforeAll(async () => {
  fx = await createProofFixture('round12')
  const u = await prisma.user.create({
    data: { tenantId: fx.tenantId, keycloakId: `kc-r12-${randomUUID()}`, email: `eic-${randomUUID().slice(0, 8)}@test.local`, role: 'EDITOR_IN_CHIEF' },
  })
  chief = makeCaller({ id: u.id, tenantId: fx.tenantId, role: 'EDITOR_IN_CHIEF' })
  section = makeCaller({ id: fx.editorId, tenantId: fx.tenantId, role: 'SECTION_EDITOR' })
})
afterAll(async () => {
  for (const j of await getQueues()[QUEUES.NOTIFICATION].getJobs(['waiting', 'delayed', 'prioritized'])) {
    if ((j?.data as { template?: string } | undefined)?.template === 'RETURNED_TO_AUTHOR') await j.remove().catch(() => {})
  }
  await fx.cleanup()
  await teardownSharedConnections()
})

const paper = (status: string, extra: Record<string, unknown> = {}) => prisma.submission.create({
  data: { tenantId: fx.tenantId, publicationId: fx.publicationId, authorId: fx.authorId, title: `Round 12 ${randomUUID().slice(0, 6)}`, status: status as never, ...extra },
})

describe('Desk Review: desk reject, or back to the author; no revision before review', () => {
  const journal = workflowFor('journal-article')

  it('offers only a desk reject as a decision before review', () => {
    for (const status of ['SUBMITTED', 'DESK_REVIEW']) expect(decisionsAt(journal, status)).toEqual(['DESK_REJECT'])
    expect(decisionsAt(journal, 'PEER_REVIEW')).toEqual(expect.arrayContaining(['ACCEPT', 'MINOR_REVISION', 'MAJOR_REVISION', 'REJECT']))
  })

  it('refuses a revision or a plain reject at desk review', async () => {
    const sub = await paper('DESK_REVIEW')
    await expect(chief.submission.makeDecision({ submissionId: sub.id, decision: 'MINOR_REVISION' })).rejects.toThrow(/desk reject/i)
    await expect(chief.submission.makeDecision({ submissionId: sub.id, decision: 'REJECT' })).rejects.toThrow(/choose Desk reject/)
    await chief.submission.makeDecision({ submissionId: sub.id, decision: 'DESK_REJECT' })
    expect((await prisma.submission.findUniqueOrThrow({ where: { id: sub.id } })).status).toBe('REJECTED')
  })

  it('returns it to the author with the reason, emailed, using no revision round', async () => {
    const sub = await paper('DESK_REVIEW', { submittedAt: new Date('2026-12-01') })
    await expect(section.submission.advanceStatus({ submissionId: sub.id, toStatus: 'DRAFT' })).rejects.toThrow(/what the author needs to change/)
    await section.submission.advanceStatus({ submissionId: sub.id, toStatus: 'DRAFT', note: 'Please add the data availability statement.' })
    const after = await prisma.submission.findUniqueOrThrow({ where: { id: sub.id } })
    expect(after.status).toBe('DRAFT')
    expect(after.revisionRound).toBe(0)
    const jobs = await getQueues()[QUEUES.NOTIFICATION].getJobs(['waiting', 'delayed', 'prioritized'])
    const mail = jobs.find(j => (j.data as { template?: string; data?: { submissionId?: string } }).template === 'RETURNED_TO_AUTHOR'
      && (j.data as { data: { submissionId: string } }).data.submissionId === sub.id)
    expect((mail?.data as { data: { reason: string } }).data.reason).toBe('Please add the data availability statement.')
    const log = await prisma.workflowLog.findFirst({ where: { submissionId: sub.id, toStatus: 'DRAFT' } })
    expect(log?.note).toBe('Please add the data availability statement.')
  })
})

describe('OBS-49: the response to reviewers', () => {
  it('editors see it; production staff don’t', async () => {
    const sub = await paper('TYPESETTING', { responseToReviewers: 'Reviewer 2 said the sample was too small; we added 40 sites.' })
    const asEditor = await chief.submission.byId({ id: sub.id }) as { responseToReviewers?: string | null }
    expect(asEditor.responseToReviewers).toMatch(/Reviewer 2/)
    const typesetter = makeCaller({ id: fx.typesetterId, tenantId: fx.tenantId, role: 'TYPESETTER' })
    const asTypesetter = await typesetter.submission.byId({ id: sub.id }) as { responseToReviewers?: string | null }
    expect(asTypesetter.responseToReviewers ?? null).toBeNull()
  })
})
