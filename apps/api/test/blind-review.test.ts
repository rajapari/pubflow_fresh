// Double-blind peer review: reviewers never receive the author's identity —
// not in API data and not in the manuscript file (they get the anonymized
// copy, never the original as a fallback). Plus the review-list visibility
// rules that apply to every journal.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { QUEUES } from '@pubflow/types'
import { prisma } from '../src/lib/prisma.js'
import { dispatchStageBots } from '../src/lib/bot-dispatch.js'
import { makeCaller, getMinio, getQueues, registerTestFileForCleanup } from './caller.js'
import { createReviewFixture, type ReviewFixture } from './fixtures.js'

const teardownSharedConnections = registerTestFileForCleanup()
afterAll(async () => { await teardownSharedConnections() })

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'

function tinyDocx(): Buffer {
  const name = Buffer.from('word/document.xml')
  const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(name.length, 26)
  const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(name.length, 28)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(1, 8); eocd.writeUInt16LE(1, 10)
  eocd.writeUInt32LE(ch.length + name.length, 12); eocd.writeUInt32LE(lh.length + name.length, 16)
  return Buffer.concat([lh, name, ch, name, eocd])
}

async function anonymizeJobs(manuscriptId: string) {
  const jobs = await getQueues()[QUEUES.EDITORIAL].getJobs(['waiting', 'delayed', 'prioritized'], 0, 500)
  return jobs.filter(j => j?.data?.type === 'ANONYMIZE' && j.data.manuscriptId === manuscriptId)
}

describe('double-blind reviewer', () => {
  let fx: ReviewFixture
  let reviewer: ReturnType<typeof makeCaller>
  let editor: ReturnType<typeof makeCaller>
  let msId: string
  const originalKey = () => `test-blind/${fx.submissionId}/original.docx`

  beforeAll(async () => {
    fx = await createReviewFixture('blind')
    reviewer = makeCaller({ id: fx.peerReviewerId, tenantId: fx.tenantId, role: 'PEER_REVIEWER' })
    editor = makeCaller({ id: fx.editorId, tenantId: fx.tenantId, role: 'SECTION_EDITOR' })
    await prisma.publication.update({ where: { id: fx.publicationId }, data: { doubleBlindReview: true } })
    await prisma.submission.update({
      where: { id: fx.submissionId },
      data: {
        status: 'PEER_REVIEW',
        coAuthors: [{ name: 'Ana López', email: 'ana@lab.example', affiliation: 'Lab' }],
        fundingStatement: 'Funded by grant 123 to Jane Doe at Example University',
      },
    })
    const minio = getMinio()
    await minio.client.putObject(minio.bucket, `test-blind/${fx.submissionId}/original.docx`, tinyDocx())
    msId = (await prisma.manuscript.create({
      data: {
        submissionId: fx.submissionId, format: 'DOCX', minioKey: `test-blind/${fx.submissionId}/original.docx`,
        minioPath: 's3://x', fileSizeBytes: tinyDocx().length, version: 1, isLatest: true,
      },
    })).id
  })
  afterAll(async () => {
    for (const j of await anonymizeJobs(msId)) await j.remove()
    await fx.cleanup()
  })

  it('submission data hides the author, co-authors and identifying statements', async () => {
    const sub = await reviewer.submission.byId({ id: fx.submissionId }) as Record<string, unknown>
    expect(sub['author']).toBeNull()
    expect(sub['authorId']).toBeNull()
    expect(sub['coAuthors']).toEqual([])
    expect(sub['fundingStatement']).toBeNull()
    expect(JSON.stringify(sub)).not.toContain('Example University')
    expect(JSON.stringify(sub)).not.toContain(originalKey())

    const { submissions } = await reviewer.submission.list({})
    expect(submissions[0]?.author).toBeNull()
    expect(await reviewer.submission.getWorkflowHistory({ id: fx.submissionId })).toEqual([])
    const versions = await reviewer.submission.getManuscriptVersions({ submissionId: fx.submissionId })
    expect(JSON.stringify(versions)).not.toContain(originalKey())
  })

  it('never gets the original file: download waits for the blind copy and queues the anonymizer once', async () => {
    await expect(reviewer.submission.getManuscriptDownloadUrl({ submissionId: fx.submissionId }))
      .rejects.toThrow(/being prepared/)
    const ms = await prisma.manuscript.findUniqueOrThrow({ where: { id: msId } })
    expect((ms.anonymization as { status?: string }).status).toBe('pending')
    expect(await anonymizeJobs(msId)).toHaveLength(1)

    // A second try while it's still running doesn't queue another job.
    await expect(reviewer.submission.getManuscriptDownloadUrl({ submissionId: fx.submissionId }))
      .rejects.toThrow(/being prepared/)
    expect(await anonymizeJobs(msId)).toHaveLength(1)

    await expect(reviewer.submission.getManuscriptEditorUrl({ submissionId: fx.submissionId }))
      .rejects.toThrow(/double-blind/)
  })

  it('a failed automatic copy keeps the reviewer waiting for an editor, not given the original', async () => {
    await prisma.manuscript.update({ where: { id: msId }, data: { anonymization: { status: 'unsupported', source: 'bot' } } })
    await expect(reviewer.submission.getManuscriptDownloadUrl({ submissionId: fx.submissionId }))
      .rejects.toThrow(/editorial office needs to prepare/)
  })

  it('an editor can upload a replacement copy (content-checked), which reviewers then get', async () => {
    const minio = getMinio()
    const bad = await editor.submission.getBlindCopyUploadUrl({ manuscriptId: msId, filename: 'b.docx', mimeType: DOCX_MIME, size: 10 })
    const badKey = new URL(bad.uploadUrl).pathname.split('/').slice(2).join('/')
    await minio.client.putObject(minio.bucket, decodeURIComponent(badKey), Buffer.from('ffd8ffe000104a464946', 'hex'))
    await expect(editor.submission.confirmBlindCopy({ manuscriptId: msId, uploadId: bad.uploadId })).rejects.toThrow(/JPEG/)

    const good = await editor.submission.getBlindCopyUploadUrl({ manuscriptId: msId, filename: 'blind.docx', mimeType: DOCX_MIME, size: 10 })
    const goodKey = decodeURIComponent(new URL(good.uploadUrl).pathname.split('/').slice(2).join('/'))
    await minio.client.putObject(minio.bucket, goodKey, tinyDocx())
    await editor.submission.confirmBlindCopy({ manuscriptId: msId, uploadId: good.uploadId })

    const ms = await prisma.manuscript.findUniqueOrThrow({ where: { id: msId } })
    expect(ms.anonymizedKey).toBe(goodKey)
    expect((ms.anonymization as { source?: string }).source).toBe('editor')

    const { url, filename } = await reviewer.submission.getManuscriptDownloadUrl({ submissionId: fx.submissionId })
    expect(decodeURIComponent(url)).toContain(goodKey)
    expect(url).not.toContain('original.docx')
    expect(filename).toBe('manuscript-v1-anonymized.docx')
  })

  it('only editors can manage the blind copy', async () => {
    await expect(reviewer.submission.regenerateBlindCopy({ manuscriptId: msId })).rejects.toThrow(/FORBIDDEN|Forbidden|permission|role/i)
    await editor.submission.regenerateBlindCopy({ manuscriptId: msId })
    const jobs = await anonymizeJobs(msId)
    expect(jobs.some(j => j.data.force === true)).toBe(true)
  })

  it('the anonymizer is queued as soon as a double-blind paper is submitted', async () => {
    for (const j of await anonymizeJobs(msId)) await j.remove()
    await prisma.manuscript.update({ where: { id: msId }, data: { anonymization: null, anonymizedKey: null } })
    await dispatchStageBots(prisma, getQueues(), fx.submissionId, 'SUBMITTED')
    expect(await anonymizeJobs(msId)).toHaveLength(1)
    // Clear the other SUBMITTED-stage jobs this test caused.
    for (const q of [QUEUES.INTAKE, QUEUES.EDITORIAL, QUEUES.COMPLIANCE]) {
      const js = await getQueues()[q].getJobs(['waiting', 'delayed', 'prioritized'], 0, 500)
      for (const j of js) if (j?.data?.submissionId === fx.submissionId && j.data.type !== 'ANONYMIZE') await j.remove()
    }
  })
})

describe('single-blind journals are unchanged', () => {
  let fx: ReviewFixture
  beforeAll(async () => {
    fx = await createReviewFixture('single-blind')
    await prisma.submission.update({ where: { id: fx.submissionId }, data: { status: 'PEER_REVIEW' } })
    await prisma.manuscript.create({
      data: {
        submissionId: fx.submissionId, format: 'DOCX', minioKey: `test-blind/${fx.submissionId}/orig.docx`,
        minioPath: 's3://x', fileSizeBytes: 10, version: 1, isLatest: true,
      },
    })
  })
  afterAll(async () => { await fx.cleanup() })

  it('the reviewer sees the author and gets the original file', async () => {
    const reviewer = makeCaller({ id: fx.peerReviewerId, tenantId: fx.tenantId, role: 'PEER_REVIEWER' })
    const sub = await reviewer.submission.byId({ id: fx.submissionId })
    expect(sub.author).not.toBeNull()
    const { url } = await reviewer.submission.getManuscriptDownloadUrl({ submissionId: fx.submissionId })
    expect(url).toContain('orig.docx')
    // W20: always a download, whatever type the uploader stored it under.
    const q = new URL(url).searchParams
    expect(q.get('response-content-disposition')).toBe("attachment; filename*=UTF-8''orig.docx")
    expect(q.get('response-content-type')).toBe('application/octet-stream')
  })
})

describe('who sees which peer reviews (every journal)', () => {
  let fx: ReviewFixture
  beforeAll(async () => { fx = await createReviewFixture('review-list') })
  afterAll(async () => { await fx.cleanup() })

  it("the author gets finished reviews without reviewers' names or confidential notes", async () => {
    await prisma.review.create({ data: { submissionId: fx.submissionId, reviewerId: fx.unassignedReviewerId, status: 'IN_PROGRESS' } })
    const author = makeCaller({ id: fx.authorId, tenantId: fx.tenantId, role: 'AUTHOR' })
    const reviews = await author.review.listForSubmission({ submissionId: fx.submissionId })
    expect(reviews).toHaveLength(1)                       // the unfinished one is hidden
    expect(reviews[0]!.reviewer).toBeNull()
    expect(reviews[0]!.reviewerId).toBeNull()
    expect(reviews[0]!.confidentialNotes).toBeNull()
    expect(reviews[0]!.comments).toBe('Public comments for the author.')
  })

  it('a reviewer sees only their own review; other tenant users see none', async () => {
    const other = makeCaller({ id: fx.unassignedReviewerId, tenantId: fx.tenantId, role: 'PEER_REVIEWER' })
    const mine = await other.review.listForSubmission({ submissionId: fx.submissionId })
    expect(mine.every(r => r.reviewerId === fx.unassignedReviewerId)).toBe(true)
    const reader = makeCaller({ id: fx.readerId, tenantId: fx.tenantId, role: 'READER' })
    expect(await reader.review.listForSubmission({ submissionId: fx.submissionId })).toEqual([])
  })

  it('editors see everything', async () => {
    const editor = makeCaller({ id: fx.editorId, tenantId: fx.tenantId, role: 'SECTION_EDITOR' })
    const all = await editor.review.listForSubmission({ submissionId: fx.submissionId })
    expect(all.some(r => r.confidentialNotes)).toBe(true)
    expect(all.some(r => r.reviewer)).toBe(true)
  })
})
