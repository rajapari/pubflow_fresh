// The correction bot, run for real against the database and storage
// (DEF-20: every run failed on its lock statement, and nothing tested the
// processor end to end).
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { Job } from 'bullmq'
import { prisma } from '../src/lib/prisma.js'
import { downloadFromMinio } from '../src/lib/storage.js'
import { writeZip, encodeXml, getDocumentXml } from '../src/lib/docx.js'
import { correctionProcessor } from '../src/processors/correction.js'
import { createFixture, uploadFixture, type Fixture } from './helpers.js'

const docx = (paragraphs: string[]) => writeZip([{
  name: 'word/document.xml',
  data: Buffer.from(`<w:document><w:body>${paragraphs.map(t => `<w:p><w:r><w:t>${encodeXml(t)}</w:t></w:r></w:p>`).join('')}</w:body></w:document>`),
}])

let fx: Fixture
beforeAll(async () => { fx = await createFixture('correction') })
afterAll(async () => { await fx.cleanup() })

describe('correctionProcessor', () => {
  it('applies accepted corrections as a new manuscript version', async () => {
    const key = `${fx.tenantId}/${fx.submissionId}/proofed-${Date.now()}.docx`
    await uploadFixture(key, docx(['2. Methods', 'The yeild rose in the Kharif season.', 'This sentence goes.']))
    await prisma.manuscript.updateMany({ where: { submissionId: fx.submissionId }, data: { isLatest: false } })
    await prisma.manuscript.create({
      data: { submissionId: fx.submissionId, version: 1, isLatest: true, format: 'DOCX', minioKey: key, minioPath: key, fileSizeBytes: 100, uploadedById: fx.authorId },
    })
    const round = await prisma.proofReview.create({ data: { submissionId: fx.submissionId, reviewerId: fx.proofReaderId } })
    const mark = (kind: 'REPLACE' | 'DELETE' | 'INSERT' | 'COMMENT', targetText: string | null, newText: string | null) =>
      prisma.proofCorrection.create({ data: { proofReviewId: round.id, submissionId: fx.submissionId, markedById: fx.proofReaderId, kind, targetText, newText, status: 'ACCEPTED' } })
    await mark('REPLACE', 'yeild', 'yield')
    await mark('DELETE', 'This sentence goes.', null)
    await mark('INSERT', 'Methods', ' and Materials')
    const comment = await mark('COMMENT', null, null)

    const result = await correctionProcessor({ data: { type: 'CORRECTION_APPLY', submissionId: fx.submissionId, requestedById: fx.editorId } } as Job)
    expect(result).toMatchObject({ applied: 3, manual: 1, newVersion: 2 })

    const latest = await prisma.manuscript.findFirstOrThrow({ where: { submissionId: fx.submissionId, isLatest: true } })
    expect(latest.version).toBe(2)
    const xml = getDocumentXml(await downloadFromMinio(latest.minioKey))
    expect(xml).toContain('2. Methods and Materials')
    expect(xml).toContain('The yield rose')
    expect(xml).not.toContain('This sentence goes.')
    // The one it can't place stays accepted, with the reason.
    const left = await prisma.proofCorrection.findUniqueOrThrow({ where: { id: comment.id } })
    expect(left.status).toBe('ACCEPTED')
    expect(left.note).toMatch(/apply manually/)
  })
})
