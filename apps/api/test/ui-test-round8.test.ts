// UI test round 8 (2026-12-23): DEF-22 (a title correction made in the
// record couldn't be closed), OBS-40 (generating from a master that is
// being rebuilt), OBS-42 (a replaced figure keeps the old caption).
import { randomUUID } from 'node:crypto'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { prisma } from '../src/lib/prisma.js'
import { assertReadyForProof } from '../src/lib/proof-gates.js'
import { QUEUES } from '@pubflow/types'
import { dispatchStageBots } from '../src/lib/bot-dispatch.js'
import { getQueues, makeCaller, registerTestFileForCleanup } from './caller.js'
import { createProofFixture, type ApiFixture } from './fixtures.js'

let fx: ApiFixture
let production: ReturnType<typeof makeCaller>
let reader: ReturnType<typeof makeCaller>
let author: ReturnType<typeof makeCaller>
let artwork: ReturnType<typeof makeCaller>
const teardownSharedConnections = registerTestFileForCleanup()

async function user(role: 'PRODUCTION_EDITOR' | 'ARTWORK_EDITOR') {
  const u = await prisma.user.create({
    data: { tenantId: fx.tenantId, keycloakId: `kc-r8-${randomUUID()}`, email: `${role.toLowerCase()}-${randomUUID().slice(0, 8)}@test.local`, role },
  })
  return makeCaller({ id: u.id, tenantId: fx.tenantId, role })
}
beforeAll(async () => {
  fx = await createProofFixture('round8')
  production = await user('PRODUCTION_EDITOR')
  artwork = await user('ARTWORK_EDITOR')
  reader = makeCaller({ id: fx.proofReaderId, tenantId: fx.tenantId, role: 'PROOF_READER' })
  author = makeCaller({ id: fx.authorId, tenantId: fx.tenantId, role: 'AUTHOR' })
})
afterAll(async () => {
  await fx.cleanup()
  await teardownSharedConnections()
})

const paper = (status: 'PROOF_REVIEW' | 'TYPESETTING' | 'PUBLISHED' = 'PROOF_REVIEW') => prisma.submission.create({
  data: { tenantId: fx.tenantId, publicationId: fx.publicationId, authorId: fx.authorId, title: `Round 8 ${randomUUID().slice(0, 6)} Rainwater Harvesting`, status },
})
const pdfNow = (submissionId: string) => prisma.output.create({
  data: { submissionId, format: 'PDF_WEB', engine: 'LATEX', status: 'COMPLETED', minioKey: `${fx.tenantId}/${submissionId}/${randomUUID()}.pdf`, generatedAt: new Date(Date.now() + 1000) },
})

describe('DEF-22: closing a correction the manuscript can’t take', () => {
  it('making it in the record closes it, and the next round can start', async () => {
    const sub = await paper()
    const round = await prisma.proofReview.create({ data: { submissionId: sub.id, reviewerId: fx.proofReaderId } })
    const c = await prisma.proofCorrection.create({
      data: { proofReviewId: round.id, submissionId: sub.id, markedById: fx.proofReaderId, kind: 'REPLACE', targetText: 'Rainwater Harvesting', newText: 'Rainwater harvesting', status: 'ACCEPTED' },
    })
    await production.proofReview.applyToRecord({ correctionId: c.id })
    const after = await prisma.proofCorrection.findUniqueOrThrow({ where: { id: c.id } })
    expect(after.status).toBe('APPLIED')
    expect(after.note).toBe('Made in the title of the submission record.')
    await pdfNow(sub.id)
    await expect(assertReadyForProof(prisma, sub.id)).resolves.toBeUndefined()
  })

  it('production can mark an accepted correction as made by hand; a proofreader can’t', async () => {
    const sub = await paper()
    const round = await prisma.proofReview.create({ data: { submissionId: sub.id, reviewerId: fx.proofReaderId } })
    const mk = (status: 'OPEN' | 'ACCEPTED') => prisma.proofCorrection.create({
      data: { proofReviewId: round.id, submissionId: sub.id, markedById: fx.proofReaderId, kind: 'REPLACE', targetText: 'Word file title', newText: 'New title', status, note: 'Target text not found in the manuscript — apply manually.' },
    })
    const open = await mk('OPEN')
    await expect(production.proofReview.setCorrectionStatus({ correctionId: open.id, status: 'APPLIED' })).rejects.toThrow(/Only an accepted correction/)
    const accepted = await mk('ACCEPTED')
    await expect(reader.proofReview.setCorrectionStatus({ correctionId: accepted.id, status: 'APPLIED' })).rejects.toThrow(/production staff/)
    await production.proofReview.setCorrectionStatus({ correctionId: accepted.id, status: 'APPLIED' })
    expect(await prisma.proofCorrection.findUniqueOrThrow({ where: { id: accepted.id } })).toMatchObject({
      // OBS-45 (round 9): the earlier note stays, with how it was made after it.
      status: 'APPLIED', note: 'Target text not found in the manuscript — apply manually. — Made by hand.',
    })
  })
})

describe('OBS-40: no file from a master that is being rebuilt', () => {
  it('generating waits while a rebuild is queued', async () => {
    const sub = await paper('TYPESETTING')
    await prisma.contentMaster.create({ data: { submissionId: sub.id, kind: 'JATS', status: 'COMPLETED', source: 'manuscript', isLatest: true, minioKey: 'x.xml' } })
    await prisma.contentMaster.create({ data: { submissionId: sub.id, kind: 'JATS', status: 'QUEUED', source: 'manuscript', note: 'Rebuilt from the corrected manuscript' } })
    await expect(production.typesetting.triggerJob({ submissionId: sub.id, engine: 'LATEX', outputFormat: 'PDF_WEB' }))
      .rejects.toThrow(/being rebuilt/)
  })
})

describe('OBS-42: a replaced figure’s caption is checked', () => {
  const figure = async (status: 'PROOF_REVIEW' | 'PUBLISHED' = 'PROOF_REVIEW') => {
    const sub = await paper(status)
    return prisma.asset.create({
      data: {
        submissionId: sub.id, uploadedById: fx.authorId, filename: 'fig01-new.png', assetType: 'FIGURE', minioKey: 'k', mimeType: 'image/png', fileSizeBytes: 10,
        figureLabel: 'Figure 1', caption: '72 dpi test file', metadata: { captionCheck: { replacedAt: new Date().toISOString(), previousFile: 'fig01.png' } },
      },
    })
  }

  it('the author or artwork staff can correct the caption, which clears the check', async () => {
    const a = await figure()
    await expect(reader.asset.updateDetails({ id: a.id, caption: 'x' })).rejects.toThrow(/artwork staff or the author|NOT_FOUND/)
    await author.asset.updateDetails({ id: a.id, caption: 'Rainfall by district, 2025' })
    const after = await prisma.asset.findUniqueOrThrow({ where: { id: a.id } })
    expect(after.caption).toBe('Rainfall by district, 2025')
    expect(after.figureLabel).toBe('Figure 1')
    expect((after.metadata as Record<string, unknown>).captionCheck).toBeUndefined()
  })

  it('approving confirms it; after publication the details are fixed', async () => {
    const a = await figure()
    await artwork.asset.approve({ id: a.id })
    expect((await prisma.asset.findUniqueOrThrow({ where: { id: a.id } })).metadata).not.toHaveProperty('captionCheck')
    const published = await figure('PUBLISHED')
    await expect(artwork.asset.updateDetails({ id: published.id, caption: 'x' })).rejects.toThrow(/published|NOT_FOUND/)
  })
})

describe('OBS-44 (round 9): entering proof review', () => {
  it('emails nobody until someone is given a proof round', async () => {
    const sub = await paper()
    await dispatchStageBots(prisma, getQueues(), sub.id, 'PROOF_REVIEW')
    const jobs = await getQueues()[QUEUES.NOTIFICATION].getJobs(['waiting', 'delayed', 'prioritized', 'active', 'completed', 'failed'], 0, 5000)
    const ready = jobs.map(j => j.data as { template: string; data: Record<string, unknown> })
      .filter(d => d.data?.['submissionId'] === sub.id && d.template === 'PROOF_READY')
    expect(ready).toEqual([])
  })
})
