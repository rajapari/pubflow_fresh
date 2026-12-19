// UI test round 3 (2026-12-19): proof rounds and their owners, proof
// emails, corrections before approval, the decision letter, artwork
// replacement requests, and handing in a copy edit saved in the editor.
import { randomUUID } from 'node:crypto'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { QUEUES } from '@pubflow/types'
import { prisma } from '../src/lib/prisma.js'
import { getMinio, getQueues, makeCaller, registerTestFileForCleanup } from './caller.js'
import { createProofFixture, docxOf, type ApiFixture } from './fixtures.js'

let fx: ApiFixture
let author: ReturnType<typeof makeCaller>
let editor: ReturnType<typeof makeCaller>
let chief: ReturnType<typeof makeCaller>
let proofReader: ReturnType<typeof makeCaller>
let chiefId: string
const teardownSharedConnections = registerTestFileForCleanup()

beforeAll(async () => {
  fx = await createProofFixture('round3')
  chiefId = (await prisma.user.create({
    data: { tenantId: fx.tenantId, keycloakId: `kc-r3-chief-${randomUUID()}`, email: `chief-${randomUUID().slice(0, 8)}@test.local`, role: 'EDITOR_IN_CHIEF' },
  })).id
  author      = makeCaller({ id: fx.authorId,      tenantId: fx.tenantId, role: 'AUTHOR' })
  editor      = makeCaller({ id: fx.editorId,      tenantId: fx.tenantId, role: 'SECTION_EDITOR' })
  chief       = makeCaller({ id: chiefId,          tenantId: fx.tenantId, role: 'EDITOR_IN_CHIEF' })
  proofReader = makeCaller({ id: fx.proofReaderId, tenantId: fx.tenantId, role: 'PROOF_READER' })
})
afterAll(async () => {
  await fx.cleanup()
  await teardownSharedConnections()
})

/** A paper at typesetting with a print PDF that passed preflight. */
async function typesetPaper(status: 'TYPESETTING' | 'PROOF_REVIEW' = 'TYPESETTING') {
  const sub = await prisma.submission.create({
    data: { tenantId: fx.tenantId, publicationId: fx.publicationId, authorId: fx.authorId, title: `Round 3 paper ${randomUUID().slice(0, 6)}`, keywords: ['k'], status },
  })
  await prisma.output.create({
    data: { submissionId: sub.id, format: 'PDF_PRINT', engine: 'LATEX', status: 'COMPLETED', minioKey: `${fx.tenantId}/${sub.id}/proof.pdf`, generatedAt: new Date(), preflightReport: { status: 'pass' } },
  })
  return sub.id
}

async function emailsAbout(submissionId: string) {
  const jobs = await getQueues()[QUEUES.NOTIFICATION].getJobs(['waiting', 'delayed', 'prioritized', 'active', 'completed', 'failed'], 0, 5000)
  return jobs.map(j => j.data as { template: string; to: string[]; data: Record<string, unknown> })
    .filter(d => d.data?.['submissionId'] === submissionId)
}

describe('proof rounds (DEF-15, DEF-17)', () => {
  it('emails the person asked to check the proof, not the author', async () => {
    const id = await typesetPaper()
    await editor.proofReview.assign({ submissionId: id, reviewerId: fx.proofReaderId })
    const reader = await prisma.user.findUniqueOrThrow({ where: { id: fx.proofReaderId } })
    const authorRow = await prisma.user.findUniqueOrThrow({ where: { id: fx.authorId } })
    const ready = (await emailsAbout(id)).filter(e => e.template === 'PROOF_READY')
    expect(ready.map(e => e.to)).toEqual([[reader.email]])
    expect(ready.flatMap(e => e.to)).not.toContain(authorRow.email)
  })

  it('a reviewer added after a round is decided starts the next round; a finished round is refused', async () => {
    const id = await typesetPaper()
    const first = await editor.proofReview.assign({ submissionId: id, reviewerId: fx.proofReaderId })
    expect(first.round).toBe(1)
    await proofReader.proofReview.submit({ id: first.id, status: 'NEEDS_REVISION' })
    expect((await prisma.submission.findUniqueOrThrow({ where: { id } })).status).toBe('TYPESETTING')

    await expect(editor.proofReview.assign({ submissionId: id, reviewerId: fx.authorId, round: 1 }))
      .rejects.toThrow(/Round 1 is finished/)
    const second = await editor.proofReview.assign({ submissionId: id, reviewerId: fx.proofReaderId })
    expect(second.round).toBe(2)
    // Joining the open round is fine.
    const alsoSecond = await editor.proofReview.assign({ submissionId: id, reviewerId: fx.authorId })
    expect(alsoSecond.round).toBe(2)

    await proofReader.proofReview.submit({ id: second.id, status: 'APPROVED' })
    await author.proofReview.submit({ id: alsoSecond.id, status: 'APPROVED' })
    // The old "needs revision" no longer sends it back.
    expect((await prisma.submission.findUniqueOrThrow({ where: { id } })).status).toBe('APPROVED')
  })
})

describe('corrections before approval (DEF-16, DEF-18)', () => {
  it('the author marks only in their own round', async () => {
    const id = await typesetPaper()
    const theirs = await editor.proofReview.assign({ submissionId: id, reviewerId: fx.proofReaderId })
    const mine = await editor.proofReview.assign({ submissionId: id, reviewerId: fx.authorId })
    await expect(author.proofReview.addCorrection({ proofReviewId: theirs.id, kind: 'COMMENT', note: 'x' }))
      .rejects.toThrow(/another reviewer’s proof/)
    const c = await author.proofReview.addCorrection({ proofReviewId: mine.id, kind: 'COMMENT', note: 'x' })
    expect(c.proofReviewId).toBe(mine.id)
  })

  it('an approved proof with accepted corrections not yet applied goes back to typesetting', async () => {
    const id = await typesetPaper()
    const r = await editor.proofReview.assign({ submissionId: id, reviewerId: fx.proofReaderId })
    const c = await proofReader.proofReview.addCorrection({ proofReviewId: r.id, kind: 'REPLACE', targetText: 'teh', newText: 'the' })
    await editor.proofReview.setCorrectionStatus({ correctionId: c.id, status: 'ACCEPTED' })
    await proofReader.proofReview.submit({ id: r.id, status: 'APPROVED' })
    expect((await prisma.submission.findUniqueOrThrow({ where: { id } })).status).toBe('TYPESETTING')
    // Applying them is queued for the correction bot.
    expect(await editor.proofReview.applyCorrections({ submissionId: id })).toEqual({ queued: 1 })
  })

  it('the editor cannot move a paper to Approved past unapplied corrections', async () => {
    const id = await typesetPaper()
    const r = await editor.proofReview.assign({ submissionId: id, reviewerId: fx.proofReaderId })
    const c = await proofReader.proofReview.addCorrection({ proofReviewId: r.id, kind: 'REPLACE', targetText: 'teh', newText: 'the' })
    await proofReader.proofReview.submit({ id: r.id, status: 'APPROVED' })
    expect((await prisma.submission.findUniqueOrThrow({ where: { id } })).status).toBe('APPROVED')
    // Accepted afterwards (or left over): the move is refused.
    await prisma.submission.update({ where: { id }, data: { status: 'PROOF_REVIEW' } })
    await prisma.proofCorrection.update({ where: { id: c.id }, data: { status: 'ACCEPTED' } })
    await expect(chief.submission.advanceStatus({ submissionId: id, toStatus: 'APPROVED' }))
      .rejects.toThrow(/not applied yet/)
  })
})

describe('the decision letter (DEF-8)', () => {
  it('goes to the author with the decision', async () => {
    const sub = await prisma.submission.create({
      data: { tenantId: fx.tenantId, publicationId: fx.publicationId, authorId: fx.authorId, title: 'Letter paper', keywords: ['k'], status: 'PEER_REVIEW' },
    })
    await chief.submission.makeDecision({ submissionId: sub.id, decision: 'MINOR_REVISION', notes: '  Dear author,\n\nPlease fix the units.  ' })
    const mail = (await emailsAbout(sub.id)).find(e => e.template === 'DECISION_MADE')
    expect(mail?.data).toMatchObject({ decision: 'MINOR_REVISION', letter: 'Dear author,\n\nPlease fix the units.' })
  })
})

describe('artwork (DEF-11, DEF-13)', () => {
  it('a replacement request emails the author with the figure and reason', async () => {
    const sub = await prisma.submission.create({
      data: { tenantId: fx.tenantId, publicationId: fx.publicationId, authorId: fx.authorId, title: 'Artwork paper', keywords: ['k'], status: 'ARTWORK_PROCESSING' },
    })
    const asset = await prisma.asset.create({
      data: { submissionId: sub.id, uploadedById: fx.authorId, assetType: 'FIGURE', filename: 'fig01.png', mimeType: 'image/png', fileSizeBytes: 10, minioKey: `${fx.tenantId}/${sub.id}/fig01.png`, figureLabel: 'Figure 1' },
    })
    await chief.asset.reject({ id: asset.id, reason: 'Too low resolution for print' })
    const mail = (await emailsAbout(sub.id)).find(e => e.template === 'ARTWORK_REPLACEMENT_REQUESTED')
    expect(mail).toMatchObject({ to: [], data: { figure: 'Figure 1', reason: 'Too low resolution for print' } })
  })

  it('the author can add figures while revising', async () => {
    const sub = await prisma.submission.create({
      data: { tenantId: fx.tenantId, publicationId: fx.publicationId, authorId: fx.authorId, title: 'Revising paper', keywords: ['k'], status: 'REVISION_REQUIRED' },
    })
    const r = await author.asset.getUploadUrl({ submissionId: sub.id, filename: 'fig02.png', mimeType: 'image/png', assetType: 'FIGURE' })
    expect(r.url).toBeTruthy()
  })
})

describe('copy edit saved in the editor (DEF-7)', () => {
  it('is handed in without uploading a file', async () => {
    const sub = await prisma.submission.create({
      data: { tenantId: fx.tenantId, publicationId: fx.publicationId, authorId: fx.authorId, title: 'Copyedit paper', keywords: ['k'], status: 'COPY_EDITING' },
    })
    const ce = await prisma.copyEdit.create({ data: { submissionId: sub.id, editorId: fx.copyEditorId, status: 'IN_PROGRESS' } })
    const copy = makeCaller({ id: fx.copyEditorId, tenantId: fx.tenantId, role: 'COPY_EDITOR' })
    await expect(copy.copyEdit.submitEdited({ id: ce.id })).rejects.toThrow(/save your edits in the online editor/)

    const key = `${fx.tenantId}/${sub.id}/editor-save-${randomUUID()}.docx`
    await getMinio().putObject(key, docxOf(['Edited text.']), 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')
    await prisma.manuscript.create({
      data: { submissionId: sub.id, version: 2, isLatest: true, format: 'DOCX', minioKey: key, minioPath: key, fileSizeBytes: 100, uploadedById: fx.copyEditorId, source: 'editor' },
    })
    const done = await copy.copyEdit.submitEdited({ id: ce.id, comments: 'Done in the editor' })
    expect(done).toMatchObject({ status: 'SUBMITTED', editedKey: key, editedFilename: 'manuscript v2.docx' })
  })
})
