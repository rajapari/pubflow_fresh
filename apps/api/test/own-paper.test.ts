// An editor who wrote a paper is its author: they never learn who reviews it.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { prisma } from '../src/lib/prisma.js'
import { makeCaller, registerTestFileForCleanup } from './caller.js'
import { createReviewFixture, type ReviewFixture } from './fixtures.js'

const teardownSharedConnections = registerTestFileForCleanup()
let rv: ReviewFixture, email: string

beforeAll(async () => {
  rv = await createReviewFixture('own')
  email = (await prisma.user.findUniqueOrThrow({ where: { id: rv.editorId } })).email
  await prisma.review.update({ where: { id: rv.reviewId }, data: { qualityReport: { status: 'warn' } } })
})
afterAll(async () => { await rv.cleanup(); await teardownSharedConnections() })

const editor = () => makeCaller({ id: rv.editorId, role: 'SECTION_EDITOR', tenantId: rv.tenantId, email } as never)

describe.each(['submitting author', 'co-author'])('an editor who is the %s', who => {
  beforeAll(async () => {
    await prisma.submission.update({
      where: { id: rv.submissionId },
      data: who === 'co-author'
        ? { authorId: rv.authorId, coAuthors: [{ name: 'Ed', email: email.toUpperCase() }] }
        : { authorId: rv.editorId, coAuthors: [] },
    })
  })

  it('reads the reviews as an author does', async () => {
    const lists = [
      await editor().review.listForSubmission({ submissionId: rv.submissionId }) as any[],
      (await editor().submission.byId({ id: rv.submissionId }) as any).reviews,
    ]
    for (const [r, ...rest] of lists) {
      expect(rest).toEqual([])
      expect(r).toMatchObject({ comments: 'Public comments for the author.', reviewer: null, reviewerId: null, confidentialNotes: null, qualityReport: null })
    }
  })

  it('cannot find them anywhere else', async () => {
    expect((await editor().review.list({})).reviews).toEqual([])
    await expect(editor().review.byId({ id: rv.reviewId })).rejects.toThrow('You are an author')
    await expect(editor().review.remind({ reviewId: rv.reviewId })).rejects.toThrow('You are an author')
    await expect(editor().review.assignReviewer({ submissionId: rv.submissionId, reviewerId: rv.unassignedReviewerId })).rejects.toThrow('You are an author')
    await expect(editor().editorial.suggestReviewers({ submissionId: rv.submissionId })).rejects.toThrow('You are an author')
    await expect(editor().editorial.draftDecisionLetter({ submissionId: rv.submissionId, decision: 'REJECT' })).rejects.toThrow('You are an author')
  })
})

it('other editors still see everything', async () => {
  await prisma.submission.update({ where: { id: rv.submissionId }, data: { authorId: rv.authorId, coAuthors: [] } })
  expect((await editor().review.listForSubmission({ submissionId: rv.submissionId }) as any[])[0].confidentialNotes).toMatch(/Editor-only/)
  expect((await editor().review.list({})).reviews).toHaveLength(1)
  expect((await editor().review.byId({ id: rv.reviewId })).reviewer.id).toBe(rv.peerReviewerId)
})
