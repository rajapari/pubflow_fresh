// Regression coverage for a batch of production-workflow gaps:
//   1. submission.advanceStatus let an editor skip copy editing entirely —
//      ACCEPTED -> COPY_EDITING -> ARTWORK_PROCESSING with no CopyEdit ever
//      created or approved. Only copyEdit.assign/approve should drive that
//      transition now.
//   2. proofReview.listForSubmission/listOutputs 403'd the very proof
//      reader they were assigned to, and the Proofing page had nothing to
//      show her because of it.
//   3. proofReview.assign never linked an actual typeset Output — a proof
//      review could be approved with no PDF behind it at all.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { makeCaller, registerTestFileForCleanup } from './caller.js'
import { createReviewFixture, createProofFixture, type ReviewFixture, type ApiFixture } from './fixtures.js'
import { prisma } from '../src/lib/prisma.js'

const teardownSharedConnections = registerTestFileForCleanup()

describe('copy editing cannot be skipped by a blind advanceStatus', () => {
  let fx: ReviewFixture
  let editor: ReturnType<typeof makeCaller>
  let copyEditorId: string

  beforeAll(async () => {
    fx = await createReviewFixture('copyedit-guard')
    editor = makeCaller({ id: fx.editorId, tenantId: fx.tenantId, role: 'SECTION_EDITOR' })
    const ce = await prisma.user.create({
      data: {
        tenantId: fx.tenantId, keycloakId: `kc-ce-${fx.submissionId}`,
        email: `ce-${fx.submissionId}@test.local`, role: 'COPY_EDITOR',
      },
    })
    copyEditorId = ce.id
  })
  afterAll(async () => { await fx.cleanup() })

  it('rejects ACCEPTED -> COPY_EDITING without an existing CopyEdit', async () => {
    await expect(editor.submission.advanceStatus({ submissionId: fx.submissionId, toStatus: 'COPY_EDITING' }))
      .rejects.toThrow(/Assign a copy editor first/i)
  })

  it('copyEdit.assign creates the task and transitions the submission itself', async () => {
    const ce = await editor.copyEdit.assign({ submissionId: fx.submissionId, editorId: copyEditorId })
    expect(ce.status).toBe('ASSIGNED')
    const sub = await prisma.submission.findUniqueOrThrow({ where: { id: fx.submissionId } })
    expect(sub.status).toBe('COPY_EDITING')
  })

  it('rejects COPY_EDITING -> ARTWORK_PROCESSING before the copy edit is approved', async () => {
    await expect(editor.submission.advanceStatus({ submissionId: fx.submissionId, toStatus: 'ARTWORK_PROCESSING' }))
      .rejects.toThrow(/copy edit must be approved/i)
  })
})

describe('proofReview.listForSubmission / listOutputs — assigned proof reader access', () => {
  let fx: ApiFixture
  let proofReader: ReturnType<typeof makeCaller>
  let unassignedReader: ReturnType<typeof makeCaller>

  beforeAll(async () => {
    fx = await createProofFixture('proof-access')
    proofReader = makeCaller({ id: fx.proofReaderId, tenantId: fx.tenantId, role: 'PROOF_READER' })
    const other = await prisma.user.create({
      data: {
        tenantId: fx.tenantId, keycloakId: `kc-pr2-${fx.submissionId}`,
        email: `pr2-${fx.submissionId}@test.local`, role: 'PROOF_READER',
      },
    })
    unassignedReader = makeCaller({ id: other.id, tenantId: fx.tenantId, role: 'PROOF_READER' })
  })
  afterAll(async () => { await fx.cleanup() })

  it('the assigned proof reader can list proof reviews for her submission', async () => {
    await expect(proofReader.proofReview.listForSubmission({ submissionId: fx.submissionId }))
      .resolves.toBeInstanceOf(Array)
  })

  it('the assigned proof reader can list outputs for her submission', async () => {
    await expect(proofReader.proofReview.listOutputs({ submissionId: fx.submissionId }))
      .resolves.toBeInstanceOf(Array)
  })

  it('a proof reader with no assignment on this submission is still denied', async () => {
    // DEF-23: the paper doesn't exist for them.
    await expect(unassignedReader.proofReview.listForSubmission({ submissionId: fx.submissionId }))
      .rejects.toThrow(/not authorized|NOT_FOUND/i)
    await expect(unassignedReader.proofReview.listOutputs({ submissionId: fx.submissionId }))
      .rejects.toThrow(/FORBIDDEN|Forbidden|NOT_FOUND/i)
  })
})

describe('proofReview.assign requires a completed output; submit requires one to approve', () => {
  let fx: ApiFixture
  let editor: ReturnType<typeof makeCaller>
  let proofReader: ReturnType<typeof makeCaller>

  beforeAll(async () => {
    fx = await createProofFixture('proof-output-gate')
    editor = makeCaller({ id: fx.editorId, tenantId: fx.tenantId, role: 'SECTION_EDITOR' })
    proofReader = makeCaller({ id: fx.proofReaderId, tenantId: fx.tenantId, role: 'PROOF_READER' })
  })
  afterAll(async () => { await fx.cleanup() })

  it('assign is rejected with no completed Output for the submission', async () => {
    await expect(editor.proofReview.assign({ submissionId: fx.submissionId, reviewerId: fx.editorId }))
      .rejects.toThrow(/no typeset PDF/i)
  })

  it('assign links the latest completed Output once one exists', async () => {
    const output = await prisma.output.create({
      data: {
        submissionId: fx.submissionId, format: 'PDF_PRINT', engine: 'LATEX',
        minioKey: `outputs/${fx.submissionId}/test.pdf`, status: 'COMPLETED', generatedAt: new Date(),
        // Every assignment now checks the print PDF passed preflight (DEF-21, round 7).
        preflightReport: { status: 'pass' },
      },
    })
    // The fixture's round 1 is still open, so the new reviewer joins it.
    const review = await editor.proofReview.assign({ submissionId: fx.submissionId, reviewerId: fx.editorId })
    expect(review.round).toBe(1)
    expect(review.outputId).toBe(output.id)
  })

  it('submit rejects an APPROVED decision when the review has no linked output', async () => {
    // fixture's own proofReview (round 1) was created directly, bypassing
    // assign() — exactly the pre-fix state: no output ever linked.
    await expect(proofReader.proofReview.submit({ id: fx.proofReviewId, status: 'APPROVED' }))
      .rejects.toThrow(/no typeset output is linked/i)
  })
})

afterAll(async () => { await teardownSharedConnections() })
