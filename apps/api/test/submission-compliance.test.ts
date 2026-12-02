// Regression coverage: the LICENSE compliance bot (apps/worker/src/processors/
// compliance.ts) is a documented "hard completeness gate" that always fails
// without a chosen license and a signed copyright agreement — but nothing in
// the app ever collected those fields, so it failed on every submission.
// submission.submit now enforces the same gate server-side (apps/api/src/
// routers/submission.ts), and submission.updateCompliance is how the author
// satisfies it.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import { makeCaller, registerTestFileForCleanup } from './caller.js'
import { prisma } from '../src/lib/prisma.js'

const teardownSharedConnections = registerTestFileForCleanup()

describe('submission.submit compliance gate', () => {
  let tenantId: string
  let publicationId: string
  let author: ReturnType<typeof makeCaller>
  let submissionId: string

  beforeAll(async () => {
    const tag = `compliance-${randomUUID().slice(0, 8)}`
    const tenant = await prisma.tenant.create({ data: { name: `T ${tag}`, slug: `t-${tag}` } })
    tenantId = tenant.id
    const authorUser = await prisma.user.create({
      data: { tenantId, keycloakId: `kc-${tag}-author`, email: `author-${tag}@test.local`, role: 'AUTHOR' },
    })
    author = makeCaller({ id: authorUser.id, tenantId, role: 'AUTHOR' })
    const publication = await prisma.publication.create({ data: { tenantId, title: `Journal ${tag}` } })
    publicationId = publication.id
  })
  afterAll(async () => {
    await prisma.submission.deleteMany({ where: { tenantId } })
    await prisma.tenant.deleteMany({ where: { id: tenantId } })
    await teardownSharedConnections()
  })

  async function createDraftWithManuscript() {
    const sub = await author.submission.create({
      publicationId, title: 'Compliance gate test submission, long enough',
      abstract: 'x'.repeat(60), keywords: ['testing'], coAuthors: [],
    })
    await prisma.manuscript.create({
      data: {
        submissionId: sub.id, format: 'DOCX', isLatest: true,
        minioPath: 'm', minioKey: `manuscripts/${sub.id}/m.docx`, fileSizeBytes: 10,
      },
    })
    return sub.id
  }

  it('rejects submit when no license or copyright agreement was ever set', async () => {
    submissionId = await createDraftWithManuscript()
    await expect(author.submission.submit({ id: submissionId })).rejects.toThrow(/license/i)
  })

  it('rejects submit when a license is chosen but copyright is not agreed to', async () => {
    const id = await createDraftWithManuscript()
    await author.submission.updateCompliance({ id, licenseType: 'CC_BY' })
    await expect(author.submission.submit({ id })).rejects.toThrow(/license/i)
  })

  it('succeeds once both license and copyright agreement are set', async () => {
    const id = await createDraftWithManuscript()
    await author.submission.updateCompliance({ id, licenseType: 'CC_BY', agreeToCopyright: true })
    const updated = await author.submission.submit({ id })
    expect(updated.status).toBe('SUBMITTED')
  })

  it('updateCompliance persists the optional ethics/funding/COI/data-availability statements', async () => {
    const id = await createDraftWithManuscript()
    const updated = await author.submission.updateCompliance({
      id,
      licenseType: 'CC0',
      agreeToCopyright: true,
      ethicsStatement: 'IRB approval #123',
      fundingStatement: 'Funded by Test Grant 456',
      coiStatement: 'No conflicts',
      dataAvailabilityStatement: 'Data at https://example.com/data',
    })
    expect(updated.ethicsStatement).toBe('IRB approval #123')
    expect(updated.fundingStatement).toBe('Funded by Test Grant 456')
    expect(updated.coiStatement).toBe('No conflicts')
    expect(updated.dataAvailabilityStatement).toBe('Data at https://example.com/data')
    expect(updated.licenseType).toBe('CC0')
    expect(updated.copyrightAgreedAt).toBeInstanceOf(Date)
  })
})
