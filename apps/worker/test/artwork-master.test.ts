// F0: approved artwork reaches the typeset files. Against the real pandoc
// and xmlvalidate services (skipped when they are down): a Word manuscript
// with a low-resolution Figure 1 and an old caption becomes a master that
// uses the approved file and the caption kept in PubFlow; changing them
// later puts them into the master in use without losing its text.
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest'
import type { Job } from 'bullmq'
import { prisma } from '../src/lib/prisma.js'
import { downloadFromMinio } from '../src/lib/storage.js'
import { contentProcessor, contentServices, figureNumberOf } from '../src/processors/content.js'
import { createFixture, uploadFixture, type Fixture } from './helpers.js'

const up = async (url: string) => { try { return (await fetch(url, { signal: AbortSignal.timeout(3000) })).ok } catch { return false } }
const PANDOC = process.env.PANDOC_SERVICE_URL ?? 'http://localhost:4000'
const services = await up(`${PANDOC}/health`) && await up(`${process.env.XMLVALIDATE_SERVICE_URL ?? 'http://localhost:4300'}/health`)
  // An image from before F0 ignores figures: it counts as down.
  && (await fetch(`${PANDOC}/master`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ kind: 'jats', inputFormat: 'markdown', content: '', figures: [{ number: 1, href: '/x' }] }) }).catch(() => null))?.status === 400

// Two different 1x1 PNGs: the manuscript's and the approved one.
const OLD_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==', 'base64')
const NEW_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')

const MANUSCRIPT = `# Results

Rainfall is shown in Figure 1.

![Figure 1. Rainfall by district (72 dpi test file)](a.png)

Yields followed rainfall.
`

let fx: Fixture
const queued: Array<{ engine: string; data: Record<string, unknown> }> = []
const realEnqueue = contentServices.enqueue
beforeAll(async () => {
  fx = await createFixture('f0')
  contentServices.enqueue = async (engine, data) => { queued.push({ engine, data }) }
})
afterAll(async () => { contentServices.enqueue = realEnqueue; await fx?.cleanup() })
afterEach(() => { queued.length = 0 })

const run = (data: Record<string, unknown>) =>
  contentProcessor({ data: { type: 'CONTENT', submissionId: fx.submissionId, ...data }, attemptsMade: 0, opts: {} } as unknown as Job)
const newMaster = (source: string) => prisma.contentMaster.create({ data: { submissionId: fx.submissionId, kind: 'JATS', source, status: 'QUEUED' } })
const masterXml = async (id: string) => {
  const row = await prisma.contentMaster.findUniqueOrThrow({ where: { id } })
  return { row, xml: (await downloadFromMinio(row.minioKey!)).toString('utf-8') }
}

describe('figure numbers', () => {
  it('come from the label, or failing that the file name', () => {
    expect(figureNumberOf('Figure 3', 'x.png')).toBe(3)
    expect(figureNumberOf('Fig. 12', 'x.png')).toBe(12)
    expect(figureNumberOf(null, 'fig01-new.png')).toBe(1)
    expect(figureNumberOf('', 'Figure_7.tif')).toBe(7)
    expect(figureNumberOf(null, 'chart.png')).toBeNull()
  })
})

describe.runIf(services)('approved artwork in the master (F0)', () => {
  let figureId: string

  it('a Word manuscript is typeset with the approved file and the caption kept in PubFlow', async () => {
    // The manuscript: a real Word file holding the low-resolution Figure 1.
    const res = await fetch(`${PANDOC}/convert`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ inputFormat: 'markdown', outputFormat: 'docx', content: Buffer.from(MANUSCRIPT).toString('base64'), resources: { 'a.png': OLD_PNG.toString('base64') } }) })
    const docx = Buffer.from(((await res.json()) as { content: string }).content, 'base64')
    const msKey = await uploadFixture(`test-fixtures/${fx.submissionId}/f0.docx`, docx)
    await prisma.manuscript.updateMany({ where: { submissionId: fx.submissionId }, data: { isLatest: false } })
    await prisma.manuscript.create({ data: { submissionId: fx.submissionId, format: 'DOCX', minioPath: msKey, minioKey: msKey, fileSizeBytes: docx.length } })
    await prisma.submission.update({ where: { id: fx.submissionId }, data: { status: 'TYPESETTING', title: 'Rainfall and Yields' } })

    // The approved replacement, with the corrected caption and alt text.
    const artKey = await uploadFixture(`test-fixtures/${fx.submissionId}/fig01-new.png`, NEW_PNG)
    const figure = await prisma.asset.create({ data: {
      submissionId: fx.submissionId, uploadedById: fx.authorId, filename: 'fig01-new.png', assetType: 'FIGURE', minioKey: artKey,
      mimeType: 'image/png', fileSizeBytes: NEW_PNG.length, figureLabel: 'Figure 1', status: 'APPROVED',
      caption: 'Rainfall by district, 2025', altText: 'Bar chart: rainfall is highest in the north',
    } })
    figureId = figure.id
    // An unapproved upload is reported, not used.
    await prisma.asset.create({ data: {
      submissionId: fx.submissionId, uploadedById: fx.authorId, filename: 'fig02.png', assetType: 'FIGURE', minioKey: artKey,
      mimeType: 'image/png', fileSizeBytes: NEW_PNG.length, figureLabel: 'Figure 2', status: 'PENDING',
    } })

    const pending = await newMaster('manuscript')
    await run({ masterId: pending.id, action: 'build', generate: ['PDF_WEB', 'HTML'] })
    const { row, xml } = await masterXml(pending.id)
    expect(xml).toMatch(/<fig id="fig-1"><label>Figure 1<\/label><caption><p>Rainfall by district, 2025<\/p><\/caption><graphic [^>]*xlink:href="artwork\/figure-1\.png"/)
    expect(xml).toContain('<alt-text>Bar chart: rainfall is highest in the north</alt-text>')
    expect(xml).not.toContain('72 dpi test file')
    // The approved file itself sits beside the master…
    const media = row.media as Record<string, string>
    expect((await downloadFromMinio(media['artwork/figure-1.png'])).equals(NEW_PNG)).toBe(true)
    // …and the typesetting jobs are given it.
    const pdfJob = queued.find(q => q.engine === 'LATEX')!
    expect(Object.keys(pdfJob.data.resourceKeys as Record<string, string>)).toContain('artwork/figure-1.png')
    expect(row.notes).toEqual(expect.arrayContaining([
      'Approved artwork placed: Figure 1.',
      expect.stringContaining('Figure 2 (fig02.png) is not approved yet'),
    ]))
    expect((row.validation as { status: string }).status).not.toBe('error')
  })

  it('a later caption change goes into the master in use, keeping its text', async () => {
    const before = await prisma.contentMaster.findFirstOrThrow({ where: { submissionId: fx.submissionId, isLatest: true } })
    // The master in use has a correction the manuscript doesn't.
    const edited = (await downloadFromMinio(before.minioKey!)).toString('utf-8').replace('Yields followed rainfall.', 'Yields closely followed rainfall.')
    const editedKey = await uploadFixture(`test-fixtures/${fx.submissionId}/edited-master.xml`, Buffer.from(edited))
    await prisma.contentMaster.update({ where: { id: before.id }, data: { minioKey: editedKey } })

    await prisma.asset.update({ where: { id: figureId }, data: { caption: 'Rainfall by district, 2025 (mm)' } })
    const pending = await newMaster('artwork')
    await run({ masterId: pending.id, action: 'artwork', generate: [] })
    const { row, xml } = await masterXml(pending.id)
    expect(row.version).toBe(before.version + 1)
    expect(xml).toContain('<caption><p>Rainfall by district, 2025 (mm)</p></caption>')
    expect(xml).toContain('Yields closely followed rainfall.')
    expect(xml).toContain('xlink:href="artwork/figure-1.png"')
    expect(queued).toEqual([])
  })
})
