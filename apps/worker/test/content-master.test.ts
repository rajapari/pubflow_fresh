// Content masters (X1), end to end against the real pandoc, xmlvalidate and
// LaTeX services: a Word manuscript becomes JATS, goes round an edit, and
// PDF, EPUB and HTML are generated from it with no step in between. A book
// of chapters is assembled into BITS. Skipped when the services are down.
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest'
import type { Job } from 'bullmq'
import { prisma } from '../src/lib/prisma.js'
import { downloadFromMinio } from '../src/lib/storage.js'
import { readZip, writeZip } from '../src/lib/docx.js'
import { contentProcessor, contentServices } from '../src/processors/content.js'
import { pandocProcessor } from '../src/processors/pandoc.js'
import { latexProcessor } from '../src/processors/latex.js'
import { createFixture, uploadFixture, type Fixture } from './helpers.js'

const up = async (url: string) => { try { return (await fetch(url, { signal: AbortSignal.timeout(3000) })).ok } catch { return false } }
const PANDOC = process.env.PANDOC_SERVICE_URL ?? 'http://localhost:4000'
const services = await up(`${PANDOC}/health`) && await up(`${process.env.XMLVALIDATE_SERVICE_URL ?? 'http://localhost:4300'}/health`)
  // The /master endpoint is new: an old image without it counts as down.
  && (await fetch(`${PANDOC}/master`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }).catch(() => null))?.status !== 404
const latexUp = await up(`${process.env.LATEX_SERVICE_URL ?? 'http://localhost:5001'}/health`)

const MANUSCRIPT = `Rivers and Their Banks

A. Writer

# Abstract

Short abstract.

# Introduction

Rivers move.[^1]

# Findings

Banks erode slowly.

[^1]: Usually downhill.
`

let fx: Fixture
const queued: Array<{ engine: string; data: Record<string, unknown> }> = []
const realEnqueue = contentServices.enqueue

beforeAll(async () => {
  fx = await createFixture('x1')
  contentServices.enqueue = async (engine, data) => { queued.push({ engine, data }) }
})
afterAll(async () => { contentServices.enqueue = realEnqueue; await fx?.cleanup() })
afterEach(() => { queued.length = 0 })

async function manuscript(submissionId: string, md: string, asWord = false) {
  let body: Buffer = Buffer.from(md)
  if (asWord) {
    // A real Word file, made by the same pandoc service.
    const res = await fetch(`${PANDOC}/convert`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ inputFormat: 'markdown', outputFormat: 'docx', content: body.toString('base64') }) })
    body = Buffer.from(((await res.json()) as { content: string }).content, 'base64')
  }
  const key = await uploadFixture(`test-fixtures/${submissionId}/ms-${Date.now()}.${asWord ? 'docx' : 'md'}`, body)
  await prisma.manuscript.updateMany({ where: { submissionId }, data: { isLatest: false } })
  return prisma.manuscript.create({ data: { submissionId, format: asWord ? 'DOCX' : 'MARKDOWN', minioPath: key, minioKey: key, fileSizeBytes: body.length } })
}

/** Valid against the official NLM DTD (the validator image installs them). */
function expectDtdValid(validation: unknown, label: string) {
  const checks = (validation as { checks: Array<{ code: string; message: string }> }).checks
  expect(checks.filter(c => ['dtd-invalid', 'dtd-error', 'dtd-unavailable'].includes(c.code))).toEqual([])
  expect(checks.some(c => c.code === 'dtd-valid' && c.message.includes(label))).toBe(true)
}

const run = async (data: Record<string, unknown>) => contentProcessor({ data: { type: 'CONTENT', ...data }, attemptsMade: 0, opts: {} } as unknown as Job)
const newMaster = (submissionId: string, kind: 'JATS' | 'BITS', source = 'manuscript') =>
  prisma.contentMaster.create({ data: { submissionId, kind, source, status: 'QUEUED' } })

describe.runIf(services)('content masters', () => {
  it('builds JATS from a Word manuscript, front matter from the record', async () => {
    await prisma.submission.update({
      where: { id: fx.submissionId },
      data: { title: 'Rivers and Their Banks', abstract: 'Short abstract.', status: 'TYPESETTING', keywords: ['rivers'], coAuthors: [{ name: 'Bea Second', email: 'bea@example.org' }] },
    })
    await manuscript(fx.submissionId, MANUSCRIPT, true)
    const row = await newMaster(fx.submissionId, 'JATS')
    await run({ submissionId: fx.submissionId, masterId: row.id, action: 'build', generate: ['HTML', 'EPUB', 'PDF_WEB'] })

    const m = await prisma.contentMaster.findUniqueOrThrow({ where: { id: row.id } })
    expect(m).toMatchObject({ status: 'COMPLETED', version: 1, isLatest: true })
    expect(m.editKey).toBeTruthy()
    expect((m.validation as { status: string }).status).toMatch(/pass|warn/)
    expectDtdValid(m.validation, 'JATS 1.3 Archiving')
    const xml = (await downloadFromMinio(m.minioKey!)).toString('utf-8')
    expect(xml).toContain('JATS (Z39.96) Journal Archiving and Interchange DTD with MathML3 v1.3')
    expect(xml).toContain('<article-title>Rivers and Their Banks</article-title>')
    expect(xml).toContain('<surname>Second</surname>')
    // The typed title and abstract are no longer in the body.
    expect(xml.split('<body>')[1]).not.toContain('Short abstract')
    expect((m.notes as string[]).join(' ')).toMatch(/front matter comes from the PubFlow record/)

    // The three files are queued from the master, nothing in between.
    expect(queued.map(q => q.engine).sort()).toEqual(['LATEX', 'PANDOC', 'PANDOC'])
    const outputs = await prisma.output.findMany({ where: { masterId: m.id } })
    expect(outputs.map(o => o.format).sort()).toEqual(['EPUB', 'HTML', 'PDF_WEB'])
    for (const q of queued) expect(q.data).toMatchObject({ inputMinioKey: m.minioKey, inputFormat: 'jats' })

    // …and the pandoc jobs really make the HTML and the EPUB.
    for (const q of queued.filter(x => x.engine === 'PANDOC')) await pandocProcessor({ data: q.data, id: 'x' } as unknown as Job)
    const html = outputs.find(o => o.format === 'HTML')!
    const done = await prisma.output.findUniqueOrThrow({ where: { id: html.id } })
    expect(done.status).toBe('COMPLETED')
    expect((await downloadFromMinio(done.minioKey)).toString('utf-8')).toContain('Banks erode slowly')
    expect((await prisma.output.findFirstOrThrow({ where: { masterId: m.id, format: 'EPUB' } })).status).toBe('COMPLETED')
  }, 120_000)

  it.runIf(latexUp)('makes the PDF from the master', async () => {
    const m = await prisma.contentMaster.findFirstOrThrow({ where: { submissionId: fx.submissionId, isLatest: true } })
    const pdf = await prisma.output.findFirstOrThrow({ where: { masterId: m.id, format: 'PDF_WEB' } })
    await latexProcessor({ data: {
      type: 'LATEX', submissionId: fx.submissionId, outputId: pdf.id, inputMinioKey: m.minioKey, inputFormat: 'jats',
      documentClass: 'article', engine: 'xelatex', passes: 2, resourceKeys: {},
    }, id: 'x' } as unknown as Job)
    const done = await prisma.output.findUniqueOrThrow({ where: { id: pdf.id } })
    expect(done.status).toBe('COMPLETED')
    expect((await downloadFromMinio(done.minioKey)).subarray(0, 4).toString()).toBe('%PDF')
  }, 300_000)

  it('takes an edited Word copy back as the next version', async () => {
    const v1 = await prisma.contentMaster.findFirstOrThrow({ where: { submissionId: fx.submissionId, isLatest: true } })
    // Edit the editing copy the way a person would in Word.
    const entries = readZip(await downloadFromMinio(v1.editKey!))
    const doc = entries.find(e => e.name === 'word/document.xml')!
    const text = doc.data.toString('utf-8')
    expect(text).not.toContain('Rivers and Their Banks') // body only: no front matter
    doc.data = Buffer.from(text.replace('Banks erode slowly.', 'Banks erode very slowly.'))
    const key = await uploadFixture(`${fx.tenantId}/${fx.submissionId}/content-edit/t/edit.docx`, writeZip(entries))

    const row = await newMaster(fx.submissionId, 'JATS', 'edit')
    await run({ submissionId: fx.submissionId, masterId: row.id, action: 'edit', editMinioKey: key, editFormat: 'docx', generate: ['HTML'] })
    const v2 = await prisma.contentMaster.findUniqueOrThrow({ where: { id: row.id } })
    expect(v2).toMatchObject({ status: 'COMPLETED', version: 2, isLatest: true })
    expect((await prisma.contentMaster.findUniqueOrThrow({ where: { id: v1.id } })).isLatest).toBe(false)
    const xml = (await downloadFromMinio(v2.minioKey!)).toString('utf-8')
    expect(xml).toContain('Banks erode very slowly.')
    expect(xml).toContain('<article-title>Rivers and Their Banks</article-title>')
    // The old version is kept as it was.
    expect((await downloadFromMinio(v1.minioKey!)).toString('utf-8')).not.toContain('very slowly')
    expect(queued).toHaveLength(1)
  }, 120_000)

  it('restores an earlier master: a new version with its text, and its outputs made again (W2)', async () => {
    const v1 = await prisma.contentMaster.findFirstOrThrow({ where: { submissionId: fx.submissionId, version: 1 } })
    const v2 = await prisma.contentMaster.findFirstOrThrow({ where: { submissionId: fx.submissionId, isLatest: true } })
    expect(v2.version).toBe(2)
    // What the content router's restore queues: the old master's XML.
    const row = await newMaster(fx.submissionId, 'JATS', 'edit')
    await run({ submissionId: fx.submissionId, masterId: row.id, action: 'edit', editMinioKey: v1.minioKey, editFormat: 'xml', generate: ['HTML', 'EPUB'] })
    const v3 = await prisma.contentMaster.findUniqueOrThrow({ where: { id: row.id } })
    expect(v3).toMatchObject({ status: 'COMPLETED', version: 3, isLatest: true })
    const xml = (await downloadFromMinio(v3.minioKey!)).toString('utf-8')
    expect(xml).toContain('Banks erode slowly.')
    expect(xml).not.toContain('very slowly')
    expectDtdValid(v3.validation, 'JATS 1.3 Archiving')
    // The outputs are made again, from the restored master.
    const outputs = await prisma.output.findMany({ where: { masterId: v3.id } })
    expect(outputs.map(o => o.format).sort()).toEqual(['EPUB', 'HTML'])
    for (const q of queued) {
      expect(q.data).toMatchObject({ inputMinioKey: v3.minioKey, inputFormat: 'jats' })
      await pandocProcessor({ data: q.data, id: 'x' } as unknown as Job)
    }
    const html = await prisma.output.findFirstOrThrow({ where: { masterId: v3.id, format: 'HTML' } })
    expect(html.status).toBe('COMPLETED')
    expect((await downloadFromMinio(html.minioKey)).toString('utf-8')).toContain('Banks erode slowly')
    // Nothing is lost: version 2 is still there as it was.
    expect((await downloadFromMinio(v2.minioKey!)).toString('utf-8')).toContain('very slowly')
  }, 120_000)

  it('records a failure the editor can act on', async () => {
    const key = await uploadFixture(`${fx.tenantId}/${fx.submissionId}/content-edit/t/bad.xml`, '<a><c></a>')
    const row = await newMaster(fx.submissionId, 'JATS', 'edit')
    await expect(run({ submissionId: fx.submissionId, masterId: row.id, action: 'edit', editMinioKey: key, editFormat: 'xml' })).rejects.toThrow(/not well-formed/)
    const failed = await prisma.contentMaster.findUniqueOrThrow({ where: { id: row.id } })
    expect(failed.status).toBe('FAILED')
    expect(failed.errorMessage).toMatch(/not well-formed/)
    // The last good version stays the latest.
    expect((await prisma.contentMaster.findFirstOrThrow({ where: { submissionId: fx.submissionId, isLatest: true } })).version).toBe(3)
  }, 60_000)

  it('skips a build whose master was deleted while it waited', async () => {
    const gone = '00000000-0000-4000-8000-000000000000'
    expect(await run({ submissionId: fx.submissionId, masterId: gone, action: 'build' })).toMatchObject({ skipped: expect.any(String) })
    expect(await run({ submissionId: fx.submissionId, masterId: gone, action: 'outputs', generate: ['HTML'] })).toMatchObject({ skipped: expect.any(String) })
  })

  it('assembles an edited volume from its chapters', async () => {
    const book = await prisma.publication.create({ data: { tenantId: fx.tenantId, title: 'Book list', type: 'BOOK' } })
    const volume = await prisma.submission.create({ data: {
      tenantId: fx.tenantId, publicationId: book.id, authorId: fx.editorId, title: 'Collected Rivers',
      keywords: [], status: 'ASSEMBLY', workflowKey: 'edited-volume',
    } })
    const chapters = []
    for (const [i, title] of ['Upstream', 'Downstream'].entries()) {
      const ch = await prisma.submission.create({ data: {
        tenantId: fx.tenantId, publicationId: book.id, authorId: fx.authorId, title, keywords: [],
        status: 'READY_FOR_ASSEMBLY', workflowKey: 'chapter', parentId: volume.id, issueOrder: 2 - i,
      } })
      await manuscript(ch.id, `# Opening\n\nText of ${title}.[^1]\n\n[^1]: Note for ${title}.\n`)
      chapters.push(ch)
    }
    const row = await newMaster(volume.id, 'BITS', 'assembled')
    await run({ submissionId: volume.id, masterId: row.id, action: 'build' })
    const m = await prisma.contentMaster.findUniqueOrThrow({ where: { id: row.id } })
    expect(m.status).toBe('COMPLETED')
    expect(m.editKey).toBeNull()
    expect((m.validation as { status: string }).status).toMatch(/pass|warn/)
    expectDtdValid(m.validation, 'BITS 2.1')
    const xml = (await downloadFromMinio(m.minioKey!)).toString('utf-8')
    expect(xml).toContain('BITS Book Interchange DTD v2.1')
    // Reading order from the book, not creation order: Downstream (1) first.
    expect(xml.indexOf('<title>Downstream</title>')).toBeLessThan(xml.indexOf('<title>Upstream</title>'))
    expect(xml).toContain('contrib-type="editor"')
    // Each chapter got its own BITS fragment master on the way.
    for (const ch of chapters) {
      const part = await prisma.contentMaster.findFirstOrThrow({ where: { submissionId: ch.id, isLatest: true } })
      expectDtdValid(part.validation, 'BITS 2.1')
      expect((await downloadFromMinio(part.minioKey!)).toString('utf-8')).toContain('<book-part-wrapper')
    }
    await prisma.submission.deleteMany({ where: { parentId: volume.id } })
    await prisma.submission.delete({ where: { id: volume.id } })
  }, 180_000)
})
