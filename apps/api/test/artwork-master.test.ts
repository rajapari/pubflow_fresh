// F0: approving a figure, or changing an approved figure's label, caption
// or alt text, puts it into the content master in use; a PDF made from an
// older master is out of date until the paper is typeset again.
import { randomUUID } from 'node:crypto'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { prisma } from '../src/lib/prisma.js'
import { assertReadyForProof } from '../src/lib/proof-gates.js'
import { makeCaller, registerTestFileForCleanup } from './caller.js'
import { createProofFixture, type ApiFixture } from './fixtures.js'

let fx: ApiFixture
let artwork: ReturnType<typeof makeCaller>
let reader: ReturnType<typeof makeCaller>
const teardownSharedConnections = registerTestFileForCleanup()

beforeAll(async () => {
  fx = await createProofFixture('f0')
  const u = await prisma.user.create({
    data: { tenantId: fx.tenantId, keycloakId: `kc-f0-${randomUUID()}`, email: `art-${randomUUID().slice(0, 8)}@test.local`, role: 'ARTWORK_EDITOR' },
  })
  artwork = makeCaller({ id: u.id, tenantId: fx.tenantId, role: 'ARTWORK_EDITOR' })
  reader = makeCaller({ id: fx.proofReaderId, tenantId: fx.tenantId, role: 'PROOF_READER' })
})
afterAll(async () => {
  await fx.cleanup()
  await teardownSharedConnections()
})

async function paper(status: 'TYPESETTING' | 'PROOF_REVIEW' | 'PEER_REVIEW', withMaster = true) {
  const sub = await prisma.submission.create({
    data: { tenantId: fx.tenantId, publicationId: fx.publicationId, authorId: fx.authorId, title: `F0 ${randomUUID().slice(0, 6)}`, status },
  })
  const master = withMaster
    ? await prisma.contentMaster.create({ data: { submissionId: sub.id, kind: 'JATS', status: 'COMPLETED', source: 'manuscript', isLatest: true, version: 1, minioKey: 'm.xml', completedAt: new Date(Date.now() - 60_000) } })
    : null
  const figure = await prisma.asset.create({
    data: { submissionId: sub.id, uploadedById: fx.authorId, filename: 'fig01.png', assetType: 'FIGURE', minioKey: 'k', mimeType: 'image/png', fileSizeBytes: 10, figureLabel: 'Figure 1', caption: 'Old caption' },
  })
  return { sub, master, figure }
}
const rebuilds = (submissionId: string) => prisma.contentMaster.findMany({ where: { submissionId, source: 'artwork', status: 'QUEUED' } })

describe('approved artwork goes into the master (F0)', () => {
  it('approving a figure puts it in; with no master yet, the first build takes it', async () => {
    const { sub, figure } = await paper('TYPESETTING')
    await artwork.asset.approve({ id: figure.id })
    expect(await rebuilds(sub.id)).toHaveLength(1)

    const early = await paper('TYPESETTING', false)
    await artwork.asset.approve({ id: early.figure.id })
    expect(await rebuilds(early.sub.id)).toHaveLength(0)
  })

  it('changing an approved figure’s caption puts it in again; an unchanged save does not', async () => {
    const { sub, figure } = await paper('PROOF_REVIEW')
    await prisma.asset.update({ where: { id: figure.id }, data: { status: 'APPROVED' } })
    await artwork.asset.updateDetails({ id: figure.id, caption: 'Old caption' })
    expect(await rebuilds(sub.id)).toHaveLength(0)
    await artwork.asset.updateDetails({ id: figure.id, caption: 'Rainfall by district, 2025' })
    const [row] = await rebuilds(sub.id)
    expect(row.note).toBe('Figure details changed: Figure 1')
  })

  it('a PDF made from an older master can’t be sent to proof or approved (OBS-43)', async () => {
    const { sub, master } = await paper('PROOF_REVIEW')
    const pdf = await prisma.output.create({
      data: { submissionId: sub.id, format: 'PDF_WEB', engine: 'LATEX', status: 'COMPLETED', minioKey: 'p.pdf', masterId: master!.id, generatedAt: new Date(Date.now() - 30_000) },
    })
    const round = await prisma.proofReview.create({ data: { submissionId: sub.id, reviewerId: fx.proofReaderId, outputId: pdf.id } })
    await expect(assertReadyForProof(prisma, sub.id)).resolves.toBeUndefined()

    // The approved figure's caption changed: the worker made master v2.
    await prisma.contentMaster.update({ where: { id: master!.id }, data: { isLatest: false } })
    const v2 = await prisma.contentMaster.create({ data: { submissionId: sub.id, kind: 'JATS', status: 'COMPLETED', source: 'artwork', isLatest: true, version: 2, minioKey: 'm2.xml', completedAt: new Date() } })
    await expect(assertReadyForProof(prisma, sub.id)).rejects.toThrow(/content master changed \(version 2\) after this PDF/)
    await expect(reader.proofReview.submit({ id: round.id, status: 'APPROVED' })).rejects.toThrow(/out of date: the content master changed/)

    // Typeset again from v2: fine.
    await prisma.output.create({
      data: { submissionId: sub.id, format: 'PDF_WEB', engine: 'LATEX', status: 'COMPLETED', minioKey: 'p2.pdf', masterId: v2.id, generatedAt: new Date(Date.now() + 1000) },
    })
    await expect(assertReadyForProof(prisma, sub.id)).resolves.toBeUndefined()
  })
})
