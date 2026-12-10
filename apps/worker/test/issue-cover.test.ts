// Print covers, with the live preflight service.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { Job } from 'bullmq'
import { prisma } from '../src/lib/prisma.js'
import { downloadFromMinio } from '../src/lib/storage.js'
import { issueProcessor } from '../src/processors/issue.js'
import { createFixture, uploadFixture, TINY_PNG, type Fixture } from './helpers.js'

describe('print cover', () => {
  let f: Fixture, issueId: string
  beforeAll(async () => {
    f = await createFixture('cover')
    issueId = (await prisma.issue.create({ data: { publicationId: f.publicationId, volume: 4, number: 2, year: 2026 } })).id
  })
  afterAll(async () => { await f.cleanup() })

  const run = (extra: object) => issueProcessor({ data: { type: 'ISSUE_COVER', issueId, caliperUm: 110, ...extra } } as Job)
  const report = async () => (await prisma.issue.findUniqueOrThrow({ where: { id: issueId } })).coverReport as any

  it('needs a page count from somewhere', async () => {
    await expect(run({})).rejects.toThrow('number of pages')
    expect((await report()).status).toBe('error')
  })

  it('is made to the journal\'s page size', async () => {
    await run({ pages: 200 })
    const r = await report()
    expect(r).toMatchObject({ status: 'done', spineMm: 11.6, widthMm: 431.6, heightMm: 297 })
    expect((await downloadFromMinio(r.key)).subarray(0, 4).toString()).toBe('%PDF')
  })

  it('uses the journal\'s cover picture when the issue has none', async () => {
    const minioKey = await uploadFixture(`test/${f.publicationId}/cover.png`, TINY_PNG, 'image/png')
    await prisma.setupFile.create({
      data: { tenantId: f.tenantId, publicationId: f.publicationId, kind: 'COVER', name: 'c', filename: 'c.png', minioKey, mimeType: 'image/png', size: 1 },
    })
    await run({ pages: 200 })
    expect((await report()).warnings.join()).toMatch(/dpi/)
  })
})
