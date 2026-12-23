// UI test round 5 (2026-12-23): what must be true before a paper goes
// (back) to proof, one file per format on the public page, replacement
// artwork, the published email, and revisions.
import { randomUUID } from 'node:crypto'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { QUEUES, emailValues } from '@pubflow/types'
import { prisma } from '../src/lib/prisma.js'
import { getMinio, getQueues, makeCaller, registerTestFileForCleanup } from './caller.js'
import { createProofFixture, docxOf, type ApiFixture } from './fixtures.js'

let fx: ApiFixture
let editor: ReturnType<typeof makeCaller>
let author: ReturnType<typeof makeCaller>
let tenantSlug: string
const teardownSharedConnections = registerTestFileForCleanup()

beforeAll(async () => {
  fx = await createProofFixture('round5')
  editor = makeCaller({ id: fx.editorId, tenantId: fx.tenantId, role: 'SECTION_EDITOR' })
  author = makeCaller({ id: fx.authorId, tenantId: fx.tenantId, role: 'AUTHOR' })
  tenantSlug = (await prisma.tenant.findUniqueOrThrow({ where: { id: fx.tenantId } })).slug
})
afterAll(async () => {
  await fx.cleanup()
  await teardownSharedConnections()
})

async function paper(status: string, extra: Record<string, unknown> = {}) {
  return prisma.submission.create({
    data: { tenantId: fx.tenantId, publicationId: fx.publicationId, authorId: fx.authorId, title: `Round 5 ${randomUUID().slice(0, 6)}`, keywords: ['k'], status: status as never, ...extra },
  })
}
const pdf = (submissionId: string, at: Date, extra: Record<string, unknown> = {}) => prisma.output.create({
  data: { submissionId, format: 'PDF_PRINT', engine: 'LATEX', status: 'COMPLETED', minioKey: `${fx.tenantId}/${submissionId}/${randomUUID()}.pdf`, generatedAt: at, createdAt: at, preflightReport: { status: 'pass' }, ...extra },
})
const manuscript = (submissionId: string, version: number, at: Date) => prisma.manuscript.create({
  data: { submissionId, version, isLatest: true, format: 'DOCX', minioKey: `${fx.tenantId}/${submissionId}/v${version}.docx`, minioPath: 'x', fileSizeBytes: 10, uploadedById: fx.authorId, uploadedAt: at },
})
async function emailsAbout(submissionId: string) {
  const jobs = await getQueues()[QUEUES.NOTIFICATION].getJobs(['waiting', 'delayed', 'prioritized', 'active', 'completed', 'failed'], 0, 5000)
  return jobs.map(j => j.data as { template: string; to: string[]; data: Record<string, unknown> })
    .filter(d => d.data?.['submissionId'] === submissionId)
}

describe('before proof review (DEF-14, DEF-21)', () => {
  it('needs a typeset PDF', async () => {
    const sub = await paper('TYPESETTING')
    await expect(editor.submission.advanceStatus({ submissionId: sub.id, toStatus: 'PROOF_REVIEW' } as never))
      .rejects.toThrow(/no typeset PDF/)
  })

  it('refuses while accepted corrections are unapplied', async () => {
    const sub = await paper('TYPESETTING')
    const out = await pdf(sub.id, new Date())
    const round = await prisma.proofReview.create({ data: { submissionId: sub.id, reviewerId: fx.proofReaderId, outputId: out.id, status: 'NEEDS_REVISION' } })
    await prisma.proofCorrection.create({ data: { proofReviewId: round.id, submissionId: sub.id, markedById: fx.proofReaderId, kind: 'REPLACE', targetText: 'a', newText: 'b', status: 'ACCEPTED' } })
    await expect(editor.proofReview.assign({ submissionId: sub.id, reviewerId: fx.proofReaderId }))
      .rejects.toThrow(/not applied yet/)
    expect((await prisma.submission.findUniqueOrThrow({ where: { id: sub.id } })).status).toBe('TYPESETTING')
  })

  it('refuses a PDF older than the manuscript, takes a fresh one', async () => {
    const sub = await paper('TYPESETTING')
    await pdf(sub.id, new Date(Date.now() - 60_000))
    await manuscript(sub.id, 3, new Date())
    await expect(editor.proofReview.assign({ submissionId: sub.id, reviewerId: fx.proofReaderId }))
      .rejects.toThrow(/changed \(version 3\) after (the last|this) PDF/)
    await pdf(sub.id, new Date(Date.now() + 1000))
    await editor.proofReview.assign({ submissionId: sub.id, reviewerId: fx.proofReaderId })
    expect((await prisma.submission.findUniqueOrThrow({ where: { id: sub.id } })).status).toBe('PROOF_REVIEW')
  })
})

describe('public page files (DEF-19)', () => {
  it('lists one file per format, never a failed one, and only those download', async () => {
    const sub = await paper('PUBLISHED', { publishedAt: new Date() })
    const epub = (at: number, status: string) => prisma.output.create({
      data: { submissionId: sub.id, format: 'EPUB', engine: 'PANDOC', status: 'COMPLETED', minioKey: `${fx.tenantId}/${sub.id}/${randomUUID()}.epub`, createdAt: new Date(Date.now() + at), validationReport: { status } },
    })
    const old = await epub(0, 'pass')
    const failed = await epub(1000, 'fail')
    const anyone = makeCaller(null)
    const art = await anyone.portal.article({ tenantSlug, doi: sub.id })
    // The newest EPUB failed, so no EPUB is offered rather than the old one beside it.
    expect(art.outputs.filter(o => o.format === 'EPUB')).toHaveLength(0)
    await expect(anyone.portal.outputDownloadUrl({ tenantSlug, outputId: failed.id })).rejects.toThrow()
    await expect(anyone.portal.outputDownloadUrl({ tenantSlug, outputId: old.id })).rejects.toThrow()
    const good = await epub(2000, 'pass')
    expect((await anyone.portal.article({ tenantSlug, doi: sub.id })).outputs.map(o => o.id)).toEqual([good.id])
  })
})

describe('replacement artwork (OBS-25)', () => {
  it('a replacement keeps the label and alt text, and the artwork editors are told', async () => {
    const artworkEditor = await prisma.user.create({
      data: { tenantId: fx.tenantId, keycloakId: `kc-r5-art-${randomUUID()}`, email: `art-${randomUUID().slice(0, 8)}@test.local`, role: 'ARTWORK_EDITOR' },
    })
    const sub = await paper('ARTWORK_PROCESSING')
    const asset = await prisma.asset.create({
      data: { submissionId: sub.id, assetType: 'FIGURE', filename: 'fig01.png', mimeType: 'image/png', minioKey: `${fx.tenantId}/${sub.id}/fig01.png`, fileSizeBytes: 10, uploadedById: fx.authorId, status: 'NEEDS_REVISION', figureLabel: 'Figure 1', altText: 'Bar chart of yields' },
    })
    const key = `${fx.tenantId}/${sub.id}/assets/fig01-v2.png`
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
    await getMinio().putObject(key, png, 'image/png')
    await author.asset.confirmUpload({ submissionId: sub.id, assetId: asset.id, minioKey: key, filename: 'fig01-v2.png', mimeType: 'image/png', fileSizeBytes: png.length, assetType: 'FIGURE' })
    const after = await prisma.asset.findUniqueOrThrow({ where: { id: asset.id } })
    expect(after).toMatchObject({ figureLabel: 'Figure 1', altText: 'Bar chart of yields', status: 'PENDING', minioKey: key })
    // OBS-42 (round 8): the kept caption and alt text are flagged for a check.
    expect(after.metadata).toMatchObject({ captionCheck: { previousFile: expect.any(String) } })
    const told = (await emailsAbout(sub.id)).find(e => e.template === 'ARTWORK_REPLACED')!
    expect(told.to).toContain(artworkEditor.email)
    expect(told.data['figure']).toBe('Figure 1')
  })
})

describe('the published email (OBS-27)', () => {
  it('links to the article and gives its DOI', () => {
    const v = emailValues('PUBLISHED', { submissionId: 'abc', title: 'T', doi: '10.1234/x.1', tenantSlug: 'press' }, { appUrl: 'https://pubflow.example.org' })
    expect(v.vars['doi']).toBe('10.1234/x.1')
    expect(v.vars['articleUrl']).toBe('https://pubflow.example.org/press/articles/10.1234/x.1')
  })
})

describe('revisions (OBS-28)', () => {
  it('keep the first submission date and carry the response to the reviewers', async () => {
    const first = new Date('2026-11-02T10:00:00Z')
    const sub = await paper('REVISION_REQUIRED', { submittedAt: first, licenseType: 'CC_BY', copyrightAgreedAt: new Date() })
    const key = `${fx.tenantId}/${sub.id}/rev.docx`
    await getMinio().putObject(key, docxOf(['Revised.']), 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')
    await manuscript(sub.id, 2, new Date())
    await author.submission.submit({ id: sub.id, responseToReviewers: 'Reviewer 1: we added the 2024 data.' })
    const after = await prisma.submission.findUniqueOrThrow({ where: { id: sub.id } })
    expect(after.submittedAt?.toISOString()).toBe(first.toISOString())
    expect(after.revisedAt).not.toBeNull()
    expect(after.responseToReviewers).toBe('Reviewer 1: we added the 2024 data.')
  })
})
