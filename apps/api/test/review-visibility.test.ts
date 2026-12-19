// Regression coverage for bugs found in a later security pass:
//   1. submission.list/submission.byId had no scoping for PEER_REVIEWER —
//      a reviewer could list/open every submission in the tenant, including
//      the editor's private decision notes.
//   2. review.list/review.byId always sent the author's name/email to a
//      reviewer, even for a publication with doubleBlindReview on.
//   3. review.assignReviewer's dueAt was z.date(), which rejects the ISO
//      string a real (non-superjson) tRPC request actually carries.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { QUEUES } from '@pubflow/types'
import { getQueues, makeCaller, registerTestFileForCleanup } from './caller.js'
import { createReviewFixture, type ReviewFixture } from './fixtures.js'
import { prisma } from '../src/lib/prisma.js'

let fx: ReviewFixture
let author: ReturnType<typeof makeCaller>
let editor: ReturnType<typeof makeCaller>
let assignedReviewer: ReturnType<typeof makeCaller>
let unassignedReviewer: ReturnType<typeof makeCaller>
const teardownSharedConnections = registerTestFileForCleanup()

beforeAll(async () => {
  fx = await createReviewFixture('review-vis')
  author             = makeCaller({ id: fx.authorId,            tenantId: fx.tenantId, role: 'AUTHOR' })
  editor             = makeCaller({ id: fx.editorId,             tenantId: fx.tenantId, role: 'SECTION_EDITOR' })
  assignedReviewer   = makeCaller({ id: fx.peerReviewerId,       tenantId: fx.tenantId, role: 'PEER_REVIEWER' })
  unassignedReviewer = makeCaller({ id: fx.unassignedReviewerId, tenantId: fx.tenantId, role: 'PEER_REVIEWER' })

  // A private editorial decision on the fixture's submission — must never
  // reach a PEER_REVIEWER, assigned or not.
  await prisma.editorialDecision.create({
    data: {
      submissionId: fx.submissionId, editorId: fx.editorId,
      decision: 'ACCEPT', notes: 'Editor-only: weak stats but acceptable.',
    },
  })
})
afterAll(async () => {
  await fx.cleanup()
  await teardownSharedConnections()
})

describe('submission.list / submission.byId — PEER_REVIEWER scoping', () => {
  it('list only returns submissions the reviewer is assigned to', async () => {
    const assigned = await assignedReviewer.submission.list({ page: 1, limit: 20 })
    expect(assigned.submissions.map((s) => s.id)).toEqual([fx.submissionId])

    const unassigned = await unassignedReviewer.submission.list({ page: 1, limit: 20 })
    expect(unassigned.submissions).toHaveLength(0)
  })

  it('byId is FORBIDDEN for a reviewer with no assignment', async () => {
    await expect(unassignedReviewer.submission.byId({ id: fx.submissionId }))
      .rejects.toThrow(/FORBIDDEN|Forbidden/i)
  })

  it('byId succeeds for the assigned reviewer but strips editorial decisions', async () => {
    const sub = await assignedReviewer.submission.byId({ id: fx.submissionId })
    expect(sub.id).toBe(fx.submissionId)
    expect(sub.decisions).toEqual([])
  })

  it('byId still shows decisions to the editor and the author', async () => {
    const asEditor = await editor.submission.byId({ id: fx.submissionId })
    expect(asEditor.decisions).toHaveLength(1)
    const asAuthor = await author.submission.byId({ id: fx.submissionId })
    expect(asAuthor.decisions).toHaveLength(1)
  })
})

describe('review.list / review.byId — double-blind review', () => {
  it('shows the author to a reviewer by default (doubleBlindReview off)', async () => {
    const { reviews } = await assignedReviewer.review.list({})
    const row = reviews.find((r) => r.id === fx.reviewId)
    expect(row?.submission.author).not.toBeNull()
  })

  it('hides the author from a reviewer once the publication turns doubleBlindReview on, but not from the editor', async () => {
    await prisma.publication.update({ where: { id: fx.publicationId }, data: { doubleBlindReview: true } })

    const { reviews } = await assignedReviewer.review.list({})
    const row = reviews.find((r) => r.id === fx.reviewId)
    expect(row?.submission.author).toBeNull()

    const byId = await assignedReviewer.review.byId({ id: fx.reviewId })
    expect(byId.submission.author).toBeNull()

    const asEditor = await editor.review.byId({ id: fx.reviewId })
    expect(asEditor.submission.author).not.toBeNull()

    await prisma.publication.update({ where: { id: fx.publicationId }, data: { doubleBlindReview: false } })
  })
})

describe('review.assignReviewer — dueAt accepts the wire-format ISO string', () => {
  it('coerces a string dueAt instead of rejecting it with "Expected date, received string"', async () => {
    const sub = await prisma.submission.create({
      data: {
        tenantId: fx.tenantId, publicationId: fx.publicationId, authorId: fx.authorId,
        title: 'Assign-reviewer dueAt coercion test submission', keywords: ['t'],
        status: 'DESK_REVIEW',
      },
    })
    const dueAtIso = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString()

    const review = await editor.review.assignReviewer({
      submissionId: sub.id,
      reviewerId: fx.peerReviewerId,
      dueAt: dueAtIso as unknown as Date,
    })
    expect(review.dueAt).toBeInstanceOf(Date)
    expect(review.dueAt?.toISOString()).toBe(dueAtIso)
  })

  it('refuses a due date in the past, and takes today', async () => {
    const sub = await prisma.submission.create({
      data: {
        tenantId: fx.tenantId, publicationId: fx.publicationId, authorId: fx.authorId,
        title: 'Assign-reviewer past due date test submission', keywords: ['t'], status: 'DESK_REVIEW',
      },
    })
    const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10)
    await expect(editor.review.assignReviewer({ submissionId: sub.id, reviewerId: fx.peerReviewerId, dueAt: day(-3) as unknown as Date }))
      .rejects.toThrow(/in the past/)
    const review = await editor.review.assignReviewer({ submissionId: sub.id, reviewerId: fx.peerReviewerId, dueAt: day(0) as unknown as Date })
    expect(review.dueAt?.toISOString().slice(0, 10)).toBe(day(0))
  })
})

describe('review.declineInvitation', () => {
  it('keeps the reason for the editors, tells them, and never shows it to the author', async () => {
    const sub = await prisma.submission.create({
      data: {
        tenantId: fx.tenantId, publicationId: fx.publicationId, authorId: fx.authorId,
        title: 'Decline reason test submission', keywords: ['t'], status: 'PEER_REVIEW',
      },
    })
    const invited = await editor.review.assignReviewer({ submissionId: sub.id, reviewerId: fx.peerReviewerId })
    await assignedReviewer.review.declineInvitation({ reviewId: invited.id, reason: '  Outside my field  ' })

    const row = await prisma.review.findUniqueOrThrow({ where: { id: invited.id } })
    expect(row).toMatchObject({ status: 'DECLINED', declineReason: 'Outside my field' })
    expect(row.declinedAt).toBeInstanceOf(Date)

    const jobs = await getQueues()[QUEUES.NOTIFICATION].getJobs(['waiting', 'delayed', 'prioritized', 'active', 'completed', 'failed'], 0, 5000)
    const mail = jobs.find(j => (j.data as { template?: string }).template === 'REVIEW_DECLINED' && (j.data as { data: { reviewId?: string } }).data.reviewId === invited.id)
    expect(mail?.data).toMatchObject({ to: [], data: { submissionId: sub.id, reason: 'Outside my field' } })

    const forEditor = await editor.review.listForSubmission({ submissionId: sub.id })
    expect(forEditor.find((r: { id: string }) => r.id === invited.id)).toMatchObject({ declineReason: 'Outside my field' })
    await prisma.submission.update({ where: { id: sub.id }, data: { status: 'REVISION_REQUIRED' } })
    const forAuthor = await author.review.listForSubmission({ submissionId: sub.id })
    expect(JSON.stringify(forAuthor)).not.toContain('Outside my field')
  })

  it('takes no reason at all', async () => {
    const sub = await prisma.submission.create({
      data: {
        tenantId: fx.tenantId, publicationId: fx.publicationId, authorId: fx.authorId,
        title: 'Decline without reason test submission', keywords: ['t'], status: 'PEER_REVIEW',
      },
    })
    const invited = await editor.review.assignReviewer({ submissionId: sub.id, reviewerId: fx.peerReviewerId })
    await assignedReviewer.review.declineInvitation({ reviewId: invited.id })
    expect(await prisma.review.findUniqueOrThrow({ where: { id: invited.id } })).toMatchObject({ status: 'DECLINED', declineReason: null })
  })
})
