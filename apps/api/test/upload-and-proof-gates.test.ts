// Manuscript upload versioning/content checks, proof decision routing, and
// the editor-side gates (no proofreading bypass, artwork warning).
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest'
import { prisma } from '../src/lib/prisma.js'
import { makeCaller, getMinio, registerTestFileForCleanup } from './caller.js'
import { createProofFixture, type ApiFixture } from './fixtures.js'

const teardownSharedConnections = registerTestFileForCleanup()
afterAll(async () => { await teardownSharedConnections() })

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'

// Smallest structurally valid .docx for the content check: a stored ZIP whose
// directory lists word/document.xml.
function tinyDocx(): Buffer {
  const name = Buffer.from('word/document.xml')
  const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(name.length, 26)
  const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(name.length, 28)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(1, 8); eocd.writeUInt16LE(1, 10)
  eocd.writeUInt32LE(ch.length + name.length, 12); eocd.writeUInt32LE(lh.length + name.length, 16)
  return Buffer.concat([lh, name, ch, name, eocd])
}

describe('manuscript upload', () => {
  let fx: ApiFixture
  let author: ReturnType<typeof makeCaller>

  beforeAll(async () => {
    fx = await createProofFixture('upload')
    author = makeCaller({ id: fx.authorId, tenantId: fx.tenantId, role: 'AUTHOR' })
  })
  afterAll(async () => { await fx.cleanup() })

  async function upload(body: Buffer, filename = 'paper.docx') {
    const { uploadId, key } = await author.submission.getUploadUrl({
      submissionId: fx.submissionId, filename, mimeType: DOCX_MIME, size: body.length || 1,
    })
    const minio = getMinio()
    await minio.client.putObject(minio.bucket, key, body, body.length)
    return author.submission.confirmUpload({ submissionId: fx.submissionId, uploadId })
  }

  it('refuses an empty file before any upload is reserved', async () => {
    await expect(author.submission.getUploadUrl({
      submissionId: fx.submissionId, filename: 'empty.docx', mimeType: DOCX_MIME, size: 0,
    })).rejects.toThrow('The file is empty.')
  })

  it('numbers each accepted upload as the next version and keeps only one latest', async () => {
    expect((await upload(tinyDocx())).version).toBe(1)
    expect((await upload(tinyDocx(), 'paper-v2.docx')).version).toBe(2)
    const rows = await prisma.manuscript.findMany({ where: { submissionId: fx.submissionId }, orderBy: { version: 'asc' } })
    expect(rows.map(m => [m.version, m.isLatest])).toEqual([[1, false], [2, true]])
    // No Pandoc normalisation output any more.
    expect(await prisma.output.count({ where: { submissionId: fx.submissionId } })).toBe(0)
  })

  it('rejects a disguised file and leaves the previous version as latest', async () => {
    const jpeg = Buffer.from('ffd8ffe000104a464946000101ffd9', 'hex')
    await expect(upload(jpeg, 'photo.docx')).rejects.toThrow(/JPEG image/)
    const latest = await prisma.manuscript.findFirstOrThrow({ where: { submissionId: fx.submissionId, isLatest: true } })
    expect(latest.version).toBe(2)
    expect(await prisma.manuscript.count({ where: { submissionId: fx.submissionId } })).toBe(2)
  })

  it('an upload reservation cannot be confirmed by another user', async () => {
    const { uploadId } = await author.submission.getUploadUrl({
      submissionId: fx.submissionId, filename: 'x.docx', mimeType: DOCX_MIME, size: 10,
    })
    const editor = makeCaller({ id: fx.editorId, tenantId: fx.tenantId, role: 'SECTION_EDITOR' })
    await expect(editor.submission.confirmUpload({ submissionId: fx.submissionId, uploadId }))
      .rejects.toThrow(/expired/)
  })
})

describe('proof decisions', () => {
  let fx: ApiFixture
  let editor: ReturnType<typeof makeCaller>
  let proofReader: ReturnType<typeof makeCaller>

  async function linkOutput() {
    const out = await prisma.output.create({
      data: {
        submissionId: fx.submissionId, format: 'PDF_WEB', engine: 'LATEX',
        minioKey: `outputs/${fx.submissionId}/web.pdf`, status: 'COMPLETED', generatedAt: new Date(),
      },
    })
    await prisma.proofReview.update({ where: { id: fx.proofReviewId }, data: { outputId: out.id } })
  }

  beforeEach(async () => {
    fx = await createProofFixture('proof-route')
    editor = makeCaller({ id: fx.editorId, tenantId: fx.tenantId, role: 'SECTION_EDITOR' })
    proofReader = makeCaller({ id: fx.proofReaderId, tenantId: fx.tenantId, role: 'PROOF_READER' })
    await linkOutput()
  })
  afterEach(async () => { await fx.cleanup() })

  it('the editor cannot approve a paper no proofreader has approved', async () => {
    await expect(editor.submission.advanceStatus({ submissionId: fx.submissionId, toStatus: 'APPROVED' }))
      .rejects.toThrow(/proofreader must approve/i)
  })

  it('"Needs revision" keeps the decision and returns the paper to typesetting', async () => {
    await proofReader.proofReview.submit({ id: fx.proofReviewId, status: 'NEEDS_REVISION', comments: 'Fix fig 2' })
    const review = await prisma.proofReview.findUniqueOrThrow({ where: { id: fx.proofReviewId } })
    expect(review.status).toBe('NEEDS_REVISION')
    const sub = await prisma.submission.findUniqueOrThrow({ where: { id: fx.submissionId } })
    expect(sub.status).toBe('TYPESETTING')
  })

  it('"Reject" also returns the paper to typesetting rather than approving it', async () => {
    await proofReader.proofReview.submit({ id: fx.proofReviewId, status: 'REJECTED' })
    const sub = await prisma.submission.findUniqueOrThrow({ where: { id: fx.submissionId } })
    expect(sub.status).toBe('TYPESETTING')
  })

  it('approval by every reviewer moves the paper to APPROVED', async () => {
    await proofReader.proofReview.submit({ id: fx.proofReviewId, status: 'APPROVED' })
    const review = await prisma.proofReview.findUniqueOrThrow({ where: { id: fx.proofReviewId } })
    expect(review.status).toBe('APPROVED')
    const sub = await prisma.submission.findUniqueOrThrow({ where: { id: fx.submissionId } })
    expect(sub.status).toBe('APPROVED')
  })
})

describe('artwork warning before typesetting', () => {
  let fx: ApiFixture
  let editor: ReturnType<typeof makeCaller>

  beforeAll(async () => {
    fx = await createProofFixture('artwork-gate')
    editor = makeCaller({ id: fx.editorId, tenantId: fx.tenantId, role: 'SECTION_EDITOR' })
    await prisma.submission.update({ where: { id: fx.submissionId }, data: { status: 'ARTWORK_PROCESSING' } })
    await prisma.asset.create({
      data: {
        submissionId: fx.submissionId, uploadedById: fx.authorId, filename: 'fig1-72dpi.jpg',
        assetType: 'FIGURE', minioKey: `assets/${fx.submissionId}/fig1.jpg`, mimeType: 'image/jpeg',
        fileSizeBytes: 100, status: 'NEEDS_REVISION',
      },
    })
    // Supplementary files have no automatic QA; they count until an editor
    // approves them.
    await prisma.asset.create({
      data: {
        submissionId: fx.submissionId, uploadedById: fx.authorId, filename: 'data.csv',
        assetType: 'SUPPLEMENTARY', minioKey: `assets/${fx.submissionId}/data.csv`, mimeType: 'text/csv',
        fileSizeBytes: 100, status: 'PENDING',
      },
    })
  })
  afterAll(async () => { await fx.cleanup() })

  it('lists unapproved files, supplementary included, and requires acknowledgement', async () => {
    const err = await editor.submission.advanceStatus({ submissionId: fx.submissionId, toStatus: 'TYPESETTING' })
      .then(() => null, (e: Error) => e)
    expect(err?.message).toMatch(/^2 files not approved: /)
    expect(err?.message).toContain('fig1-72dpi.jpg (needs revision)')
    expect(err?.message).toContain('data.csv (not reviewed yet)')
    await editor.submission.advanceStatus({
      submissionId: fx.submissionId, toStatus: 'TYPESETTING', acknowledgeArtworkIssues: true,
    })
    const sub = await prisma.submission.findUniqueOrThrow({ where: { id: fx.submissionId } })
    expect(sub.status).toBe('TYPESETTING')
  })
})

describe('copy editor submission', () => {
  let fx: ApiFixture
  let copyEditor: ReturnType<typeof makeCaller>
  let ceId: string

  beforeAll(async () => {
    fx = await createProofFixture('ce-file')
    copyEditor = makeCaller({ id: fx.copyEditorId, tenantId: fx.tenantId, role: 'COPY_EDITOR' })
    ceId = (await prisma.copyEdit.create({
      data: { submissionId: fx.submissionId, editorId: fx.copyEditorId, status: 'IN_PROGRESS' },
    })).id
  })
  afterAll(async () => { await fx.cleanup() })

  it('refuses a storage key from outside this submission', async () => {
    await expect(copyEditor.copyEdit.submitEdited({ id: ceId, minioKey: 'other-tenant/other-sub/x.docx', filename: 'x.docx' }))
      .rejects.toThrow(/upload the file again/)
  })

  it('keeps the uploaded filename alongside the generated storage key', async () => {
    const { minioKey } = await copyEditor.copyEdit.getUploadUrl({
      id: ceId, filename: 'Smith-2026 edited.docx', mimeType: DOCX_MIME, size: 10,
    })
    const ce = await copyEditor.copyEdit.submitEdited({ id: ceId, minioKey, filename: 'Smith-2026 edited.docx' })
    expect(ce.editedKey).toBe(minioKey)
    expect(ce.editedFilename).toBe('Smith-2026 edited.docx')
  })
})
