// Regression coverage: ORCID iDs were never validated anywhere — "1234"
// was accepted (as a co-author's ORCID, or the user's own) and rendered as
// a broken https://orcid.org/1234 link on the published article. ORCID's
// real format is NNNN-NNNN-NNNN-NNNK with an ISO 7064 MOD 11-2 checksum
// digit K — format alone isn't enough to catch a wrong-but-well-shaped id,
// so these check the checksum too, not just the regex.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { makeCaller, registerTestFileForCleanup } from './caller.js'
import { prisma } from '../src/lib/prisma.js'
import { randomUUID } from 'node:crypto'

const teardownSharedConnections = registerTestFileForCleanup()
const REAL_ORCID = '0000-0002-1825-0097' // ORCID's own documented example id

describe('ORCID validation', () => {
  let tenantId: string
  let publicationId: string
  let author: ReturnType<typeof makeCaller>

  beforeAll(async () => {
    const tag = `orcid-${randomUUID().slice(0, 8)}`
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

  it('submission.create rejects a co-author ORCID that is well-formed but fails the checksum', async () => {
    await expect(author.submission.create({
      publicationId, title: 'ORCID validation test submission, long enough',
      abstract: 'x'.repeat(60), keywords: ['testing'],
      coAuthors: [{ name: 'Co Author', email: 'co@test.local', orcid: '0000-0002-1825-0098' }],
    })).rejects.toThrow()
  })

  it('submission.create rejects a short junk ORCID like "1234"', async () => {
    await expect(author.submission.create({
      publicationId, title: 'ORCID validation test submission, long enough',
      abstract: 'x'.repeat(60), keywords: ['testing'],
      coAuthors: [{ name: 'Co Author', email: 'co@test.local', orcid: '1234' }],
    })).rejects.toThrow()
  })

  it('submission.create accepts a real, checksum-valid ORCID', async () => {
    const sub = await author.submission.create({
      publicationId, title: 'ORCID validation test submission, long enough',
      abstract: 'x'.repeat(60), keywords: ['testing'],
      coAuthors: [{ name: 'Co Author', email: 'co@test.local', orcid: REAL_ORCID }],
    })
    expect((sub.coAuthors as Array<{ orcid?: string }>)[0]?.orcid).toBe(REAL_ORCID)
  })

  it('submission.create accepts a pasted full ORCID profile URL, normalizing it to the bare id', async () => {
    const sub = await author.submission.create({
      publicationId, title: 'ORCID validation test submission, long enough',
      abstract: 'x'.repeat(60), keywords: ['testing'],
      coAuthors: [{ name: 'Co Author', email: 'co@test.local', orcid: `https://orcid.org/${REAL_ORCID}` }],
    })
    expect((sub.coAuthors as Array<{ orcid?: string }>)[0]?.orcid).toBe(REAL_ORCID)
  })

  it('submission.create leaves a blank co-author ORCID alone (optional field)', async () => {
    const sub = await author.submission.create({
      publicationId, title: 'ORCID validation test submission, long enough',
      abstract: 'x'.repeat(60), keywords: ['testing'],
      coAuthors: [{ name: 'Co Author', email: 'co@test.local' }],
    })
    expect(sub).toBeTruthy()
  })

  it("user.updateProfile rejects an invalid ORCID and accepts a valid one or clearing it", async () => {
    await expect(author.user.updateProfile({ orcid: '1234' })).rejects.toThrow()
    await expect(author.user.updateProfile({ orcid: REAL_ORCID })).resolves.toMatchObject({ orcid: REAL_ORCID })
    await expect(author.user.updateProfile({ orcid: null })).resolves.toMatchObject({ orcid: null })
  })
})
