// Vector artwork checks and figure permissions.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { Job } from 'bullmq'
import { randomUUID } from 'node:crypto'
import { prisma } from '../src/lib/prisma.js'
import { writeZip, encodeXml } from '../src/lib/docx.js'
import { downloadFromMinio } from '../src/lib/storage.js'
import { captionPermission } from '../src/processors/permissions.js'
import { complianceProcessor } from '../src/processors/compliance.js'
import { imageProcessor } from '../src/processors/image.js'
import { createFixture, uploadFixture, TINY_PNG, type Fixture } from './helpers.js'

describe('permission wording', () => {
  it.each([
    ['Figure 1. Life cycle of the beetle. Adapted from Smith et al. (2010).', 'needed'],
    ['Table 2. Prices. Source: World Bank.', 'needed'],
    ['Figure 3. Cell signalling. Created with BioRender.com.', 'needed'],
    ['Figure 4. The bridge. © 2015 Jane Doe.', 'needed'],
    ['Figure 5. Reproduced from Lee (2012) with permission from Elsevier.', 'stated'],
    ['Figure 6. Modified from Kim (2019), licensed under CC BY 4.0.', 'stated'],
  ])('%s', (text, state) => expect(captionPermission(text)?.state).toBe(state))

  it.each([
    'Figure 1. Growth of rice over two seasons. Error bars show one standard deviation.',
    'Table 1. Source: authors’ own work.',
    'Figure 2. Photograph of Paris at night, taken in 2019.',
    'Figure 3. Values were taken every hour.',
  ])('%s is their own', text => expect(captionPermission(text)).toBeNull())
})

describe('the bots, with the live image service', () => {
  let f: Fixture
  beforeAll(async () => { f = await createFixture('artbots') })
  afterAll(async () => { await f.cleanup() })

  async function check(filename: string, mimeType: string, content: string | Buffer) {
    const key = await uploadFixture(`test/${randomUUID()}/${filename}`, content, mimeType)
    const a = await prisma.asset.create({
      data: { submissionId: f.submissionId, uploadedById: f.authorId, filename, assetType: 'FIGURE', minioKey: key, mimeType, fileSizeBytes: 1 },
    })
    const job = { data: { type: 'IMAGE', assetId: a.id, submissionId: f.submissionId, inputMinioKey: key, tasks: ['VALIDATE_DPI'] } } as Job
    await imageProcessor(job).catch(() => {})
    return prisma.asset.findUniqueOrThrow({ where: { id: a.id } })
  }

  it('turns an EPS into a PDF with a preview', async () => {
    const a = await check('fig.eps', 'application/postscript',
      '%!PS-Adobe-3.0 EPSF-3.0\n%%BoundingBox: 0 0 200 100\n1 0 0 setrgbcolor 10 10 100 50 rectfill\n0 0 moveto 200 100 lineto stroke\nshowpage\n%%EOF\n')
    expect(a.status).toBe('PENDING')
    const { vector } = a.metadata as any
    expect((await downloadFromMinio(vector.pdfKey)).subarray(0, 4).toString()).toBe('%PDF')
    expect((await downloadFromMinio(a.minioKeyProcessed!)).subarray(1, 4).toString()).toBe('PNG')
  })

  it('flags an SVG whose fonts are missing', async () => {
    const a = await check('fig.svg', 'image/svg+xml', '<svg xmlns="http://www.w3.org/2000/svg" width="99" height="99"><text x="9" y="50" font-family="Arial">Hi</text></svg>')
    expect(a.status).toBe('NEEDS_REVISION')
    expect((a.metadata as any).validation.issues[0]).toMatch(/Arial/)
  })

  it('refuses a damaged drawing', async () => {
    expect((await check('fig.pdf', 'application/pdf', '%PDF-junk')).status).toBe('REJECTED')
  })

  it('lists borrowed figures and remembers which were cleared', async () => {
    const texts = ['Figure 1. Adapted from Smith (2010).', 'Figure 2. Growth over time.']
    const key = await uploadFixture(`test/${f.submissionId}/perm.docx`, writeZip([{
      name: 'word/document.xml',
      data: Buffer.from(`<w:document><w:body>${texts.map(t => `<w:p><w:r><w:t>${encodeXml(t)}</w:t></w:r></w:p>`).join('')}</w:body></w:document>`),
    }]))
    await prisma.manuscript.create({ data: { submissionId: f.submissionId, format: 'DOCX', minioPath: key, minioKey: key, fileSizeBytes: 1 } })
    await prisma.asset.deleteMany({ where: { submissionId: f.submissionId } })
    await prisma.asset.create({ data: {
      submissionId: f.submissionId, uploadedById: f.authorId, filename: 'a.png', assetType: 'FIGURE',
      minioKey: await uploadFixture(`test/${f.submissionId}/a.png`, TINY_PNG), mimeType: 'image/png', fileSizeBytes: 1,
    } })
    const run = () => complianceProcessor({ data: { type: 'PERMISSIONS', submissionId: f.submissionId } } as Job) as Promise<any>
    const first = await run()
    expect(first).toMatchObject({ status: 'warn', items: [{ label: 'Figure 1', state: 'needed' }] })
    expect(first.notes).toBeUndefined()
    await prisma.submission.update({
      where: { id: f.submissionId },
      data: { permissionsReport: { ...first, items: [{ ...first.items[0], cleared: { by: 'x', at: 'now' } }] } },
    })
    expect(await run()).toMatchObject({ status: 'pass', items: [{ cleared: { by: 'x' } }] })
  })
})
