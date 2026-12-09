// Anonymizer bot (double-blind review) against the live services/preflight
// /anonymize endpoint: the blind copy is stored next to the original and
// recorded on the Manuscript; the original is never modified.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import { prisma } from '../src/lib/prisma.js'
import { downloadFromMinio } from '../src/lib/storage.js'
import { runAnonymize, blindKeyFor } from '../src/processors/anonymize.js'
import { createFixture, uploadFixture, type Fixture } from './helpers.js'

const TEX = String.raw`\documentclass{article}
\title{Rainwater harvesting outcomes}
\author{Jane Doe\thanks{Example University, jane.doe@uni.example}}
\begin{document}\maketitle
As J. Doe and Ana López showed earlier, yields improve. See Doe (2020).
\end{document}`

let fx: Fixture
beforeAll(async () => {
  fx = await createFixture('anonymize')
  await prisma.user.update({
    where: { id: fx.authorId },
    data: { firstName: 'Jane', lastName: 'Doe', email: 'jane.doe@uni.example', affiliation: 'Example University' },
  })
  await prisma.submission.update({
    where: { id: fx.submissionId },
    data: { coAuthors: [{ name: 'Ana López', email: 'ana@lab.example' }] },
  })
})
afterAll(async () => { await fx.cleanup() })

async function manuscript(content: Buffer | string, format: 'LATEX' | 'DOCX' = 'LATEX') {
  const key = await uploadFixture(`test-fixtures/${randomUUID()}/paper.${format === 'LATEX' ? 'tex' : 'docx'}`, content)
  return prisma.manuscript.create({
    data: { submissionId: fx.submissionId, format, minioKey: key, minioPath: 's3://x', fileSizeBytes: 10 },
  })
}

describe('runAnonymize', () => {
  it('does nothing for a single-blind journal', async () => {
    const ms = await manuscript(TEX)
    expect(await runAnonymize(fx.submissionId, ms.id)).toMatchObject({ skipped: true })
  })

  it('stores a blind copy and a report for a double-blind journal', async () => {
    await prisma.publication.update({ where: { id: fx.publicationId }, data: { doubleBlindReview: true } })
    const ms = await manuscript(TEX)
    await runAnonymize(fx.submissionId, ms.id)

    const after = await prisma.manuscript.findUniqueOrThrow({ where: { id: ms.id } })
    expect(after.anonymizedKey).toBe(blindKeyFor(ms.minioKey))
    const report = after.anonymization as { status: string; source: string; replaced: Record<string, number>; residual: Array<{ term: string }> }
    expect(report.status).toBe('done')
    expect(report.source).toBe('bot')
    expect(report.replaced['name']).toBeGreaterThanOrEqual(2)
    expect(report.residual.map(r => r.term)).toContain('Doe')     // "Doe (2020)" left for an editor

    const blind = (await downloadFromMinio(after.anonymizedKey!)).toString('utf-8')
    expect(blind).not.toMatch(/Jane|J\. Doe|López|jane\.doe@|Example University/)
    expect(blind).toContain('\\author{Anonymous}')
    expect((await downloadFromMinio(ms.minioKey)).toString('utf-8')).toBe(TEX)   // original untouched
  })

  it('records an unsupported file (old .doc) without making a copy', async () => {
    const ms = await manuscript(Buffer.concat([Buffer.from('d0cf11e0a1b11ae1', 'hex'), Buffer.alloc(64)]), 'DOCX')
    await runAnonymize(fx.submissionId, ms.id)
    const after = await prisma.manuscript.findUniqueOrThrow({ where: { id: ms.id } })
    expect(after.anonymizedKey).toBeNull()
    expect(after.anonymization).toMatchObject({ status: 'unsupported' })
  })

  it("leaves an editor's own copy alone unless forced", async () => {
    const ms = await manuscript(TEX)
    await prisma.manuscript.update({
      where: { id: ms.id },
      data: { anonymizedKey: 'editor/copy.tex', anonymization: { status: 'done', source: 'editor' } },
    })
    expect(await runAnonymize(fx.submissionId, ms.id)).toMatchObject({ skipped: true })
    await runAnonymize(fx.submissionId, ms.id, true)
    const after = await prisma.manuscript.findUniqueOrThrow({ where: { id: ms.id } })
    expect(after.anonymizedKey).toBe(blindKeyFor(ms.minioKey))
  })
})

describe('blindKeyFor', () => {
  it('puts .blind before the extension, in the same folder', () => {
    expect(blindKeyFor('t/pub/j/sub/abc123.docx')).toBe('t/pub/j/sub/abc123.blind.docx')
    expect(blindKeyFor('t/sub/noext')).toBe('t/sub/noext.blind')
  })
})
