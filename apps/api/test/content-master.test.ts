// Content masters (X1): who may build and edit them, when, and how
// typesetting and stage arrival use them. The conversion itself is tested
// in apps/worker/test/content-master.test.ts against the real services.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { masterKindFor, mastersOpenAt, workflowFor, stageOf } from '@pubflow/types'
import { prisma } from '../src/lib/prisma.js'
import { dispatchStageBots } from '../src/lib/bot-dispatch.js'
import { makeCaller, getQueues, getMinio, registerTestFileForCleanup } from './caller.js'
import { createProofFixture, type ApiFixture } from './fixtures.js'

const teardownSharedConnections = registerTestFileForCleanup()
let fx: ApiFixture
const typesetter = () => makeCaller({ id: fx.typesetterId, role: 'TYPESETTER', tenantId: fx.tenantId })
const author = () => makeCaller({ id: fx.authorId, role: 'AUTHOR', tenantId: fx.tenantId })
const outsider = () => makeCaller({ id: fx.outsiderEditorId, role: 'SECTION_EDITOR', tenantId: fx.outsiderTenantId })

async function setStatus(status: string, id = fx.submissionId) {
  await prisma.contentMaster.deleteMany({ where: { submissionId: id } })
  await prisma.submission.update({ where: { id }, data: { status: status as never } })
}
const completedMaster = (submissionId = fx.submissionId) => prisma.contentMaster.create({
  data: {
    submissionId, kind: 'JATS', source: 'manuscript', status: 'COMPLETED', version: 1, isLatest: true,
    minioKey: `masters/${submissionId}/v1/master.xml`, media: { 'media/image1.png': `masters/${submissionId}/v1/media/image1.png` },
  },
})

beforeAll(async () => { fx = await createProofFixture('x1') })
afterAll(async () => {
  // No worker runs in tests: take this file's jobs back off the queues.
  for (const q of [getQueues().content, getQueues().pandoc]) {
    for (const job of await q.getJobs(['waiting', 'delayed', 'prioritized'])) {
      if (job?.data?.submissionId && (await prisma.submission.findFirst({ where: { id: job.data.submissionId, tenantId: fx.tenantId }, select: { id: true } }))) await job.remove()
    }
  }
  await fx.cleanup(); await teardownSharedConnections()
})

describe('which master each workflow keeps', () => {
  it('articles JATS, books BITS, parts fragments, books of parts assembled', () => {
    expect(masterKindFor('journal-article')).toBe('jats')
    expect(masterKindFor('special-issue-article')).toBe('jats')
    for (const k of ['book', 'textbook', 'trade-fiction', 'trade-nonfiction']) expect(masterKindFor(k)).toBe('book')
    expect(masterKindFor('chapter')).toBe('part')
    expect(masterKindFor('reference-entry')).toBe('part')
    expect(masterKindFor('edited-volume')).toBe('assembled')
    expect(masterKindFor('reference-work')).toBe('assembled')
    expect(masterKindFor('multi-volume-set')).toBeNull()
  })

  it('opens once copyediting is done and runs at typesetting and assembly', () => {
    expect(mastersOpenAt('journal-article', 'COPY_EDITING')).toBe(false)
    expect(mastersOpenAt('journal-article', 'TYPESETTING')).toBe(true)
    expect(mastersOpenAt('journal-article', 'PEER_REVIEW')).toBe(false)
    expect(mastersOpenAt('edited-volume', 'ASSEMBLY')).toBe(true)
    expect(stageOf(workflowFor('journal-article'), 'TYPESETTING')?.bots).toContain('content-master')
    expect(stageOf(workflowFor('edited-volume'), 'ASSEMBLY')?.bots).toContain('content-master')
    expect(stageOf(workflowFor('chapter'), 'TYPESETTING')?.bots).toContain('content-master')
  })
})

describe('content router', () => {
  it('lists the masters for production staff only', async () => {
    await setStatus('TYPESETTING')
    const res = await typesetter().content.list({ submissionId: fx.submissionId })
    expect(res).toMatchObject({ kind: 'jats', open: true, published: false, masters: [] })
    await expect(author().content.list({ submissionId: fx.submissionId })).rejects.toThrow(/production staff/)
    await expect(outsider().content.list({ submissionId: fx.submissionId })).rejects.toThrow()
  })

  it('queues a build, one at a time', async () => {
    await setStatus('TYPESETTING')
    const { masterId } = await typesetter().content.build({ submissionId: fx.submissionId })
    const row = await prisma.contentMaster.findUniqueOrThrow({ where: { id: masterId } })
    expect(row).toMatchObject({ status: 'QUEUED', kind: 'JATS', source: 'manuscript', createdById: fx.typesetterId })
    await expect(typesetter().content.build({ submissionId: fx.submissionId })).rejects.toThrow(/already under way/)
  })

  it('refuses before copyediting is done and after publication', async () => {
    await setStatus('COPY_EDITING')
    await expect(typesetter().content.build({ submissionId: fx.submissionId })).rejects.toThrow(/once copyediting is done/)
    await setStatus('PUBLISHED')
    // DEF-23: production staff no longer see a published paper at all.
    await expect(typesetter().content.build({ submissionId: fx.submissionId })).rejects.toThrow(/published|NOT_FOUND/)
    await setStatus('TYPESETTING')
  })

  it('generates files only from a finished master', async () => {
    await setStatus('TYPESETTING')
    await expect(typesetter().content.generate({ submissionId: fx.submissionId, formats: ['HTML'] })).rejects.toThrow(/Build the master first/)
    const m = await completedMaster()
    expect(await typesetter().content.generate({ submissionId: fx.submissionId, formats: ['HTML', 'EPUB'] })).toEqual({ masterId: m.id })
  })

  it('takes edits as Word, ODT or XML, from its own upload folder only', async () => {
    await setStatus('TYPESETTING')
    await completedMaster()
    await expect(typesetter().content.editUploadUrl({ submissionId: fx.submissionId, filename: 'edit.pdf' })).rejects.toThrow(/Word/)
    const { minioKey } = await typesetter().content.editUploadUrl({ submissionId: fx.submissionId, filename: 'my edit.xml' })
    expect(minioKey).toContain(`${fx.tenantId}/${fx.submissionId}/content-edit/`)
    await expect(typesetter().content.submitEdit({ submissionId: fx.submissionId, minioKey: `${fx.tenantId}/${fx.submissionId}/elsewhere/x.xml` }))
      .rejects.toThrow(/Invalid upload/)
    await expect(typesetter().content.submitEdit({ submissionId: fx.submissionId, minioKey })).rejects.toThrow(/missing from storage/)

    const minio = getMinio()
    await minio.client.putObject(minio.bucket, minioKey, Buffer.from('not xml at all'))
    await expect(typesetter().content.submitEdit({ submissionId: fx.submissionId, minioKey })).rejects.toThrow(/not XML/)
    await minio.client.putObject(minio.bucket, minioKey, Buffer.from('<article><body><p>x</p></body></article>'))
    const { masterId } = await typesetter().content.submitEdit({ submissionId: fx.submissionId, minioKey, note: 'Fixed a typo' })
    expect(await prisma.contentMaster.findUniqueOrThrow({ where: { id: masterId } })).toMatchObject({ source: 'edit', note: 'Fixed a typo', status: 'QUEUED' })
    await minio.client.removeObject(minio.bucket, minioKey)
  })

  it('does not take edits for a book of parts', async () => {
    const book = await prisma.publication.create({ data: { tenantId: fx.tenantId, title: 'Books', type: 'BOOK' } })
    const vol = await prisma.submission.create({ data: {
      tenantId: fx.tenantId, publicationId: book.id, authorId: fx.editorId, title: 'A volume', keywords: [],
      status: 'ASSEMBLY', workflowKey: 'edited-volume',
    } })
    await expect(typesetter().content.editUploadUrl({ submissionId: vol.id, filename: 'x.docx' })).rejects.toThrow(/Edit the chapter/)
    const res = await typesetter().content.list({ submissionId: vol.id })
    expect(res.kind).toBe('assembled')
    await prisma.submission.delete({ where: { id: vol.id } })
  })
})

describe('on arrival', () => {
  it('builds the master on first arriving at typesetting, not on coming back', async () => {
    await setStatus('TYPESETTING')
    await dispatchStageBots(prisma, getQueues(), fx.submissionId, 'TYPESETTING')
    const rows = await prisma.contentMaster.findMany({ where: { submissionId: fx.submissionId } })
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ status: 'QUEUED', createdById: null })
    // Back from proofs with changes: the master already holds them.
    await dispatchStageBots(prisma, getQueues(), fx.submissionId, 'TYPESETTING')
    expect(await prisma.contentMaster.count({ where: { submissionId: fx.submissionId } })).toBe(1)
  })

  it('is a tool that can be switched off', async () => {
    await setStatus('TYPESETTING')
    await prisma.toolSetting.create({ data: { tenantId: fx.tenantId, publicationId: fx.publicationId, toolKey: 'content-master', enabled: false } })
    await dispatchStageBots(prisma, getQueues(), fx.submissionId, 'TYPESETTING')
    expect(await prisma.contentMaster.count({ where: { submissionId: fx.submissionId } })).toBe(0)
    await prisma.toolSetting.deleteMany({ where: { tenantId: fx.tenantId, toolKey: 'content-master' } })
  })
})

describe('typesetting from the master', () => {
  it('makes manual outputs from the latest master, with its images', async () => {
    await setStatus('TYPESETTING')
    const m = await completedMaster()
    const { outputId } = await typesetter().typesetting.triggerJob({ submissionId: fx.submissionId, engine: 'PANDOC', outputFormat: 'HTML' })
    expect((await prisma.output.findUniqueOrThrow({ where: { id: outputId } })).masterId).toBe(m.id)
    const jobs = await getQueues().pandoc.getJobs(['waiting', 'delayed', 'prioritized'])
    const job = jobs.find(j => j.data.outputId === outputId)!
    expect(job.data).toMatchObject({ inputMinioKey: m.minioKey, inputFormat: 'jats', resourceKeys: m.media })
    await job.remove()
  })
})
