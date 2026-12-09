// Editorial setup (action item 6.1–6.3): reviewer conflict-of-interest
// checks at assignment, member affiliations, style profiles and layout
// templates.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import { prisma } from '../src/lib/prisma.js'
import { makeCaller, registerTestFileForCleanup } from './caller.js'
import { createReviewFixture, type ReviewFixture } from './fixtures.js'
import { sharedInstitution, normalizeAffiliation } from '../src/lib/reviewer-coi.js'
import { MinioStorage } from '../src/plugins/minio.js'

let fx: ReviewFixture
let editor: ReturnType<typeof makeCaller>
let chief: ReturnType<typeof makeCaller>
let prod: ReturnType<typeof makeCaller>
const teardownSharedConnections = registerTestFileForCleanup()
const minio = new MinioStorage()
const objects: string[] = []

async function reviewer(label: string, affiliation: string | null, email?: string) {
  return prisma.user.create({
    data: {
      tenantId: fx.tenantId, keycloakId: `kc-setup-${label}-${randomUUID().slice(0, 6)}`,
      email: email ?? `${label}-${randomUUID().slice(0, 6)}@rev.local`,
      role: 'PEER_REVIEWER', affiliation, firstName: label, lastName: 'Reviewer',
    },
  })
}

async function deskReviewSubmission(coAuthors: unknown[] = []) {
  return prisma.submission.create({
    data: {
      tenantId: fx.tenantId, publicationId: fx.publicationId, authorId: fx.authorId,
      title: 'Conflict of interest test submission title', keywords: ['t'],
      status: 'DESK_REVIEW', coAuthors: coAuthors as never,
    },
  })
}

beforeAll(async () => {
  fx = await createReviewFixture('setup')
  editor = makeCaller({ id: fx.editorId, tenantId: fx.tenantId, role: 'SECTION_EDITOR' })
  chief  = makeCaller({ id: fx.editorId, tenantId: fx.tenantId, role: 'EDITOR_IN_CHIEF' })
  // Style profiles and layout templates are production setup (2026-12-09).
  prod   = makeCaller({ id: fx.editorId, tenantId: fx.tenantId, role: 'PRODUCTION_EDITOR' })
  await prisma.user.update({
    where: { id: fx.authorId },
    data: { affiliation: 'Department of Biology, University of Exampleton, UK' },
  })
})
afterAll(async () => {
  for (const k of objects) await minio.client.removeObject(minio.bucket, k).catch(() => {})
  await fx.cleanup()
  await teardownSharedConnections()
})

describe('sharedInstitution', () => {
  it('matches the same institution written differently', () => {
    expect(sharedInstitution('Dept. of Chemistry, University of Exampleton', 'Department of Biology, University of Exampleton, UK'))
      .toBe('university of exampleton')
    expect(sharedInstitution('The Université de Montréal', 'universite de montreal')).toBeTruthy()
    expect(sharedInstitution('Uni A', 'uni a')).toBeTruthy() // identical strings always match
  })
  it("doesn't match on shared departments, countries or blanks", () => {
    expect(sharedInstitution('Department of Biology, University of Elsewhere, UK', 'Department of Biology, University of Exampleton, UK')).toBeNull()
    expect(sharedInstitution('Acme Labs, USA', 'Other Org, USA')).toBeNull()
    expect(sharedInstitution(null, 'University of Exampleton')).toBeNull()
    expect(sharedInstitution('  ', 'University of Exampleton')).toBeNull()
  })
  it('normalizes case, accents, punctuation and "&"', () => {
    expect(normalizeAffiliation('  The  Royal College of Art & Design. ')).toBe('royal college of art and design')
  })
})

describe('review.assignReviewer conflict checks', () => {
  it('refuses the submitting author and a co-author outright', async () => {
    const coAuthor = await reviewer('coauth', null, `co-${randomUUID().slice(0, 6)}@rev.local`)
    const sub = await deskReviewSubmission([{ name: 'Co Author', email: coAuthor.email.toUpperCase() }])
    await expect(editor.review.assignReviewer({ submissionId: sub.id, reviewerId: coAuthor.id }))
      .rejects.toMatchObject({ code: 'BAD_REQUEST', message: expect.stringMatching(/co-author/) })

    await prisma.user.update({ where: { id: fx.authorId }, data: { role: 'PEER_REVIEWER' } })
    try {
      await expect(editor.review.assignReviewer({ submissionId: sub.id, reviewerId: fx.authorId }))
        .rejects.toMatchObject({ code: 'BAD_REQUEST', message: expect.stringMatching(/submitting author/) })
    } finally {
      await prisma.user.update({ where: { id: fx.authorId }, data: { role: 'AUTHOR' } })
    }
  })

  it('refuses a second open invitation but allows re-inviting after a decline', async () => {
    const r = await reviewer('twice', 'Somewhere Institute')
    const sub = await deskReviewSubmission()
    const first = await editor.review.assignReviewer({ submissionId: sub.id, reviewerId: r.id })
    await expect(editor.review.assignReviewer({ submissionId: sub.id, reviewerId: r.id }))
      .rejects.toMatchObject({ code: 'BAD_REQUEST', message: expect.stringMatching(/open invitation/) })
    await prisma.review.update({ where: { id: first.id }, data: { status: 'DECLINED' } })
    await expect(editor.review.assignReviewer({ submissionId: sub.id, reviewerId: r.id })).resolves.toBeTruthy()
  })

  it('warns about a shared institution (author or co-author) and assigns once acknowledged', async () => {
    const colleague = await reviewer('colleague', 'University of Exampleton, School of Medicine')
    const sub = await deskReviewSubmission()
    await expect(editor.review.assignReviewer({ submissionId: sub.id, reviewerId: colleague.id }))
      .rejects.toMatchObject({ code: 'PRECONDITION_FAILED', message: expect.stringMatching(/same institution as the author/) })
    const review = await editor.review.assignReviewer({ submissionId: sub.id, reviewerId: colleague.id, acknowledgeConflict: true })
    expect(review.reviewerId).toBe(colleague.id)

    const coColleague = await reviewer('cocolleague', 'Northfield Hospital')
    const sub2 = await deskReviewSubmission([{ name: 'Dr Co', email: 'dr.co@x.local', affiliation: 'Northfield Hospital, Leeds' }])
    await expect(editor.review.assignReviewer({ submissionId: sub2.id, reviewerId: coColleague.id }))
      .rejects.toMatchObject({ code: 'PRECONDITION_FAILED', message: expect.stringMatching(/co-author Dr Co/) })
  })

  it('suggestReviewers leaves conflicted reviewers out and says which are hard blocks', async () => {
    const colleague = await reviewer('sugg-colleague', 'University of Exampleton')
    const clean = await reviewer('sugg-clean', 'Far Away College')
    const sub = await deskReviewSubmission()
    const res = await editor.editorial.suggestReviewers({ submissionId: sub.id, limit: 20 })
    expect(res.candidates.map(c => c.id)).toContain(clean.id)
    expect(res.excluded.find(e => e.id === colleague.id)).toMatchObject({ hard: false, reason: expect.stringMatching(/same institution/) })
  })
})

describe('member affiliations', () => {
  it('chief editors can set and clear a member affiliation; section editors and other tenants cannot', async () => {
    await chief.tenant.updateUserAffiliation({ userId: fx.peerReviewerId, affiliation: '  Institute of Testing  ' })
    expect((await prisma.user.findUnique({ where: { id: fx.peerReviewerId } }))?.affiliation).toBe('Institute of Testing')
    const listed = await chief.tenant.listUsers({})
    expect(listed.find(u => u.id === fx.peerReviewerId)?.affiliation).toBe('Institute of Testing')

    await chief.tenant.updateUserAffiliation({ userId: fx.peerReviewerId, affiliation: '' })
    expect((await prisma.user.findUnique({ where: { id: fx.peerReviewerId } }))?.affiliation).toBeNull()

    await expect(editor.tenant.updateUserAffiliation({ userId: fx.peerReviewerId, affiliation: 'X Institute' }))
      .rejects.toMatchObject({ code: 'FORBIDDEN' })
    const outsider = makeCaller({ id: fx.outsiderEditorId, tenantId: fx.outsiderTenantId, role: 'EDITOR_IN_CHIEF' })
    await expect(outsider.tenant.updateUserAffiliation({ userId: fx.peerReviewerId, affiliation: 'X Institute' }))
      .rejects.toMatchObject({ code: 'NOT_FOUND' })
  })
})

describe('style profiles', () => {
  it('are managed by production setup roles, not section editors', async () => {
    await expect(editor.styleProfile.create({ name: 'Not mine', manual: 'APA7' }))
      .rejects.toMatchObject({ code: 'FORBIDDEN' })
    await expect(editor.layoutTemplate.getUploadUrl({ filename: 'x.cls', mimeType: 'application/x-tex' }))
      .rejects.toMatchObject({ code: 'FORBIDDEN' })
  })

  it('reports a duplicate name as a conflict, not a server error', async () => {
    await prod.styleProfile.create({ name: 'House APA', manual: 'APA7', publicationId: fx.publicationId })
    await expect(prod.styleProfile.create({ name: 'House APA', manual: 'CHICAGO17' }))
      .rejects.toMatchObject({ code: 'CONFLICT', message: expect.stringMatching(/already exists/) })
    const other = await prod.styleProfile.create({ name: 'House Chicago', manual: 'CHICAGO17' })
    await expect(prod.styleProfile.update({ id: other.id, name: 'House APA' }))
      .rejects.toMatchObject({ code: 'CONFLICT' })
  })
})

describe('layout templates', () => {
  async function uploaded(name: string) {
    const { url, minioKey } = await prod.layoutTemplate.getUploadUrl({ filename: name, mimeType: 'application/x-tex' })
    expect(url).toBeTruthy()
    await minio.client.putObject(minio.bucket, minioKey, Buffer.from('\\ProvidesClass{x}'))
    objects.push(minioKey)
    return minioKey
  }

  it('keeps unsafe characters out of the storage key', async () => {
    const { minioKey } = await prod.layoutTemplate.getUploadUrl({ filename: '../../evil/../x y.cls', mimeType: 'application/x-tex' })
    expect(minioKey.startsWith(`templates/${fx.tenantId}/sources/`)).toBe(true)
    expect(minioKey).not.toContain('..')
    expect(minioKey.slice(`templates/${fx.tenantId}/sources/`.length)).not.toContain('/')
  })

  it("rejects another tenant's file and a file that was never uploaded", async () => {
    await expect(prod.layoutTemplate.create({
      name: 'Stolen', sourceFormat: 'LATEX', targetEngine: 'LATEX',
      sourceMinioKey: `templates/${fx.outsiderTenantId}/sources/1_x.cls`,
    })).rejects.toMatchObject({ code: 'BAD_REQUEST', message: 'Invalid template file' })
    await expect(prod.layoutTemplate.create({
      name: 'Missing', sourceFormat: 'LATEX', targetEngine: 'LATEX',
      sourceMinioKey: `templates/${fx.tenantId}/sources/${Date.now()}_never.cls`,
    })).rejects.toMatchObject({ code: 'BAD_REQUEST', message: /not uploaded/ })
  })

  it('keeps one default per engine: a Scribus default does not unset the LaTeX one', async () => {
    const latex = await prod.layoutTemplate.create({
      name: 'LaTeX layout', sourceFormat: 'LATEX', targetEngine: 'LATEX',
      sourceMinioKey: await uploaded('a.cls'), publicationId: fx.publicationId, isDefault: true,
    })
    const scribus = await prod.layoutTemplate.create({
      name: 'Scribus layout', sourceFormat: 'IDML', targetEngine: 'SCRIBUS',
      sourceMinioKey: await uploaded('b.idml'), publicationId: fx.publicationId, isDefault: true,
    })
    const latex2 = await prod.layoutTemplate.create({
      name: 'LaTeX layout 2', sourceFormat: 'LATEX', targetEngine: 'LATEX',
      sourceMinioKey: await uploaded('c.cls'), publicationId: fx.publicationId,
    })
    const isDefault = async (id: string) => (await prisma.layoutTemplate.findUnique({ where: { id } }))?.isDefault
    expect(await isDefault(latex.id)).toBe(true)
    expect(await isDefault(scribus.id)).toBe(true)

    await prod.layoutTemplate.update({ id: latex2.id, isDefault: true })
    expect(await isDefault(latex2.id)).toBe(true)
    expect(await isDefault(latex.id)).toBe(false)
    expect(await isDefault(scribus.id)).toBe(true)

    const outsider = makeCaller({ id: fx.outsiderEditorId, tenantId: fx.outsiderTenantId, role: 'PRODUCTION_EDITOR' })
    await expect(outsider.layoutTemplate.update({ id: latex.id, isDefault: true })).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })
})
