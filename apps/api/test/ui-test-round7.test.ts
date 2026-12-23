// UI test round 7 (2026-12-23): DEF-21 on the reviewer-assignment route
// (the paper already in proof review), open rounds following the newest
// PDF, and corrections to text the typeset files take from the record.
import { randomUUID } from 'node:crypto'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { prisma } from '../src/lib/prisma.js'
import { makeCaller, registerTestFileForCleanup } from './caller.js'
import { createProofFixture, type ApiFixture } from './fixtures.js'

let fx: ApiFixture
let editor: ReturnType<typeof makeCaller>
let production: ReturnType<typeof makeCaller>
let reader: ReturnType<typeof makeCaller>
const teardownSharedConnections = registerTestFileForCleanup()

beforeAll(async () => {
  fx = await createProofFixture('round7')
  editor = makeCaller({ id: fx.editorId, tenantId: fx.tenantId, role: 'SECTION_EDITOR' })
  const prod = await prisma.user.create({
    data: { tenantId: fx.tenantId, keycloakId: `kc-r7-${randomUUID()}`, email: `prod-${randomUUID().slice(0, 8)}@test.local`, role: 'PRODUCTION_EDITOR' },
  })
  production = makeCaller({ id: prod.id, tenantId: fx.tenantId, role: 'PRODUCTION_EDITOR' })
  reader = makeCaller({ id: fx.proofReaderId, tenantId: fx.tenantId, role: 'PROOF_READER' })
})
afterAll(async () => {
  await fx.cleanup()
  await teardownSharedConnections()
})

const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000)
async function paperInProof(title = `Round 7 ${randomUUID().slice(0, 6)} Rainwater Harvesting in Dry Farms`) {
  return prisma.submission.create({
    data: { tenantId: fx.tenantId, publicationId: fx.publicationId, authorId: fx.authorId, title, abstract: 'An abstract.', keywords: ['rainwater'], status: 'PROOF_REVIEW' },
  })
}
const pdf = (submissionId: string, at: Date) => prisma.output.create({
  data: { submissionId, format: 'PDF_WEB', engine: 'LATEX', status: 'COMPLETED', minioKey: `${fx.tenantId}/${submissionId}/${randomUUID()}.pdf`, generatedAt: at, createdAt: at },
})
const manuscript = (submissionId: string, version: number, at: Date) => prisma.manuscript.create({
  data: { submissionId, version, isLatest: true, format: 'DOCX', minioKey: `${fx.tenantId}/${submissionId}/v${version}.docx`, minioPath: 'x', fileSizeBytes: 10, uploadedById: fx.authorId, uploadedAt: at },
})

describe('DEF-21 on the assignment route', () => {
  it('a reviewer added while the paper is in proof review is refused a PDF older than the manuscript', async () => {
    const sub = await paperInProof()
    const old = await pdf(sub.id, minutesAgo(100))   // 03:11 PM
    await manuscript(sub.id, 6, minutesAgo(50))      // v6, the corrections
    await expect(editor.proofReview.assign({ submissionId: sub.id, reviewerId: fx.proofReaderId, outputId: old.id }))
      .rejects.toThrow(/changed \(version 6\) after this PDF/)
    const fresh = await pdf(sub.id, minutesAgo(10)) // 04:52 PM
    const r = await editor.proofReview.assign({ submissionId: sub.id, reviewerId: fx.proofReaderId, outputId: fresh.id })
    expect(r.outputId).toBe(fresh.id)
  })

  it('an open round moves to the newest PDF, and an outdated one cannot be approved', async () => {
    const sub = await paperInProof()
    const old = await pdf(sub.id, minutesAgo(100))
    const round = await prisma.proofReview.create({ data: { submissionId: sub.id, reviewerId: fx.proofReaderId, outputId: old.id, round: 2 } })
    await manuscript(sub.id, 6, minutesAgo(50))
    // Corrections made, not yet typeset: the old PDF can't be approved.
    await expect(reader.proofReview.submit({ id: round.id, status: 'APPROVED' })).rejects.toThrow(/out of date: the manuscript changed \(version 6\)/)
    // Typeset again: the round follows the new PDF and can be approved.
    const fresh = await pdf(sub.id, minutesAgo(5))
    const wb = await reader.proofReview.workbench({ proofReviewId: round.id })
    expect(wb.review.outputId).toBe(fresh.id)
    await reader.proofReview.submit({ id: round.id, status: 'APPROVED' })
    expect((await prisma.proofReview.findUniqueOrThrow({ where: { id: round.id } })).outputId).toBe(fresh.id)
  })
})

describe('corrections to the title (OBS-38)', () => {
  it('are flagged as record text and can be made in the record', async () => {
    const sub = await paperInProof()
    const made = await pdf(sub.id, minutesAgo(30))
    await prisma.contentMaster.create({ data: { submissionId: sub.id, kind: 'JATS', status: 'COMPLETED', source: 'manuscript' } })
    const round = await prisma.proofReview.create({ data: { submissionId: sub.id, reviewerId: fx.proofReaderId, outputId: made.id } })
    const c = await prisma.proofCorrection.create({
      data: { proofReviewId: round.id, submissionId: sub.id, markedById: fx.proofReaderId, kind: 'REPLACE', targetText: 'Rainwater Harvesting', newText: 'Rainwater harvesting' },
    })
    const wb = await production.proofReview.workbench({ proofReviewId: round.id })
    expect(wb.recordFields[c.id]).toBe('title')
    await expect(production.proofReview.applyToRecord({ correctionId: c.id })).rejects.toThrow(/Accept the correction first/)
    await prisma.proofCorrection.update({ where: { id: c.id }, data: { status: 'ACCEPTED' } })
    await expect(reader.proofReview.applyToRecord({ correctionId: c.id })).rejects.toThrow(/production staff/)
    expect(await production.proofReview.applyToRecord({ correctionId: c.id })).toEqual({ field: 'title', rebuilt: true })
    const after = await prisma.submission.findUniqueOrThrow({ where: { id: sub.id } })
    expect(after.title).toMatch(/Rainwater harvesting in Dry Farms$/)
    // The master is rebuilt from the changed record (OBS-39)...
    expect(await prisma.contentMaster.findFirst({ where: { submissionId: sub.id, status: 'QUEUED', note: 'Rebuilt after the title changed' } })).not.toBeNull()
    // ...and the PDF made before the change can't be approved.
    await expect(reader.proofReview.submit({ id: round.id, status: 'APPROVED' })).rejects.toThrow(/out of date: the title in the submission record changed/)
    await pdf(sub.id, new Date(Date.now() + 1000))
    await reader.proofReview.submit({ id: round.id, status: 'APPROVED' })
    // Done: no longer flagged.
    expect((await production.proofReview.workbench({ proofReviewId: round.id })).recordFields[c.id]).toBeUndefined()
  })
})
