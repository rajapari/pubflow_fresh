// Who sees and does what with the bots' findings: review quality, author queries.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { QUEUES } from '@pubflow/types'
import { prisma } from '../src/lib/prisma.js'
import { getQueues, makeCaller, registerTestFileForCleanup } from './caller.js'
import { createProofFixture, createReviewFixture, type ApiFixture, type ReviewFixture } from './fixtures.js'

const teardownSharedConnections = registerTestFileForCleanup()
let fx: ApiFixture, rv: ReviewFixture

beforeAll(async () => {
  fx = await createProofFixture('botfeat')
  rv = await createReviewFixture('botfeat')
})
afterAll(async () => {
  // Leave nothing behind for a running worker to pick up.
  for (const name of [QUEUES.NOTIFICATION, QUEUES.COPYEDIT, QUEUES.EDITORIAL]) {
    for (const j of await getQueues()[name].getJobs(['waiting', 'delayed', 'prioritized'])) {
      const id = (j?.data as { submissionId?: string; data?: { submissionId?: string } } | undefined)
      if ([fx.submissionId, rv.submissionId].includes(id?.submissionId ?? id?.data?.submissionId ?? '')) await j.remove().catch(() => {})
    }
  }
  await fx.cleanup(); await rv.cleanup()
  await teardownSharedConnections()
})

describe('review quality', () => {
  it('is for editors only', async () => {
    await prisma.review.update({ where: { id: rv.reviewId }, data: { qualityReport: { status: 'warn', issues: [{ message: 'Very short' }] } } })
    const as = (id: string, role: string) => makeCaller({ id, role: role as never, tenantId: rv.tenantId })
    const seen = async (id: string, role: string) =>
      (await as(id, role).review.listForSubmission({ submissionId: rv.submissionId }) as any[])[0]
    expect((await seen(rv.editorId, 'SECTION_EDITOR')).qualityReport).toBeTruthy()
    expect((await seen(rv.authorId, 'AUTHOR')).qualityReport).toBeNull()
    expect((await seen(rv.peerReviewerId, 'PEER_REVIEWER')).qualityReport).toBeNull()
    expect((await as(rv.peerReviewerId, 'PEER_REVIEWER').review.byId({ id: rv.reviewId }) as any).qualityReport).toBeNull()
  })
})

describe('author queries', () => {
  const as = (id: string, role: string, tenantId = fx.tenantId) => makeCaller({ id, role: role as never, tenantId })
  const desk = () => as(fx.copyEditorId, 'COPY_EDITOR')
  const author = () => as(fx.authorId, 'AUTHOR')
  let q1: string, q2: string

  it('only the assigned copy editor can ask', async () => {
    const input = { submissionId: fx.submissionId, question: 'Which year was the survey?' }
    // DEF-23: an unassigned copy editor doesn't see the paper at all.
    await expect(desk().authorQuery.add(input)).rejects.toThrow(/FORBIDDEN|NOT_FOUND/)
    await prisma.copyEdit.create({ data: { submissionId: fx.submissionId, editorId: fx.copyEditorId } })
    q1 = (await desk().authorQuery.add(input)).id
    q2 = (await desk().authorQuery.add({ ...input, question: 'Please define "NDVI".' })).id
    await expect(author().authorQuery.add(input)).rejects.toThrow('FORBIDDEN')
    await expect(as(fx.outsiderEditorId, 'SECTION_EDITOR', fx.outsiderTenantId).authorQuery.list({ submissionId: fx.submissionId })).rejects.toThrow('NOT_FOUND')
    await expect(as(fx.proofReaderId, 'PROOF_READER').authorQuery.list({ submissionId: fx.submissionId })).rejects.toThrow(/FORBIDDEN|NOT_FOUND/)
  })

  it('reach the author only when sent, numbered in order', async () => {
    expect((await author().authorQuery.list({ submissionId: fx.submissionId })).queries).toEqual([])
    await expect(author().authorQuery.answer({ id: q1, answer: '2020' })).rejects.toThrow('closed')
    await desk().authorQuery.edit({ id: q2, question: 'Please define NDVI.' })
    expect(await desk().authorQuery.send({ submissionId: fx.submissionId, ids: [q1, q2] })).toEqual({ sent: 2 })
    const seen = await author().authorQuery.list({ submissionId: fx.submissionId })
    expect(seen.side).toBe('author')
    expect(seen.queries.map((q: any) => [q.number, q.question])).toEqual([[1, 'Which year was the survey?'], [2, 'Please define NDVI.']])
    await expect(desk().authorQuery.edit({ id: q1, question: 'Changed after sending' })).rejects.toThrow('just changed')
    await expect(desk().authorQuery.send({ submissionId: fx.submissionId, ids: [q1] })).rejects.toThrow('just changed')
  })

  it('are answered by the author and closed by the copy editor', async () => {
    await expect(desk().authorQuery.answer({ id: q1, answer: '2020' })).rejects.toThrow('FORBIDDEN')
    expect(await author().authorQuery.answer({ id: q1, answer: '2020' })).toEqual({ open: 1 })
    expect(await author().authorQuery.answer({ id: q2, answer: 'A vegetation index' })).toEqual({ open: 0 })
    await desk().authorQuery.resolve({ id: q1 })
    await expect(author().authorQuery.answer({ id: q1, answer: 'Too late' })).rejects.toThrow('closed')
  })
})
