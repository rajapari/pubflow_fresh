// Publisher setup (2026-12-09): the Production Editor role, publisher /
// journal production settings with inheritance, setup files (logos, covers,
// author kits, fonts, ICC profiles), licence enforcement on submissions,
// publisher-level defaults, and the public portal not leaking private data.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import { prisma } from '../src/lib/prisma.js'
import { makeCaller, registerTestFileForCleanup } from './caller.js'
import { createReviewFixture, type ReviewFixture } from './fixtures.js'
import { defaultStyleProfile } from '../src/lib/production-scope.js'
import { MinioStorage } from '../src/plugins/minio.js'

let fx: ReviewFixture
let prod: ReturnType<typeof makeCaller>
let section: ReturnType<typeof makeCaller>
let author: ReturnType<typeof makeCaller>
let outsider: ReturnType<typeof makeCaller>
let publisherId: string
const teardownSharedConnections = registerTestFileForCleanup()
const minio = new MinioStorage()

// Minimal valid headers for the byte checks.
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64)])
const ICC = (() => { const b = Buffer.alloc(128); b.write('acsp', 36, 'latin1'); return b })()
const TTF = Buffer.concat([Buffer.from([0, 1, 0, 0]), Buffer.alloc(64)])

type Caller = ReturnType<typeof makeCaller>
async function upload(caller: Caller, scope: Record<string, string>, kind: 'LOGO' | 'COVER' | 'AUTHOR_KIT' | 'FONT' | 'ICC_PROFILE', filename: string, bytes: Buffer) {
  const { uploadId, uploadUrl, mimeType } = await caller.setupFile.getUploadUrl({ ...scope, kind, filename, size: bytes.length })
  const res = await fetch(uploadUrl, { method: 'PUT', body: bytes, headers: { 'Content-Type': mimeType } })
  expect(res.ok).toBe(true)
  return caller.setupFile.confirmUpload({ uploadId })
}

beforeAll(async () => {
  fx = await createReviewFixture('pubsetup')
  prod     = makeCaller({ id: fx.editorId, tenantId: fx.tenantId, role: 'PRODUCTION_EDITOR' })
  section  = makeCaller({ id: fx.editorId, tenantId: fx.tenantId, role: 'SECTION_EDITOR' })
  author   = makeCaller({ id: fx.authorId, tenantId: fx.tenantId, role: 'AUTHOR' })
  outsider = makeCaller({ id: fx.outsiderEditorId, tenantId: fx.outsiderTenantId, role: 'PRODUCTION_EDITOR' })
  publisherId = (await prod.publisher.create({ name: `Pub ${randomUUID().slice(0, 6)}` })).id
  await prod.publisher.setJournalPublisher({ publicationId: fx.publicationId, publisherId })
})
afterAll(async () => {
  const files = await prisma.setupFile.findMany({ where: { tenantId: fx.tenantId }, select: { minioKey: true } })
  for (const f of files) await minio.client.removeObject(minio.bucket, f.minioKey).catch(() => {})
  await fx.cleanup()
  await teardownSharedConnections()
})

describe('access', () => {
  it('setup is for production editors, chief editors and admins only', async () => {
    await expect(section.publisher.list()).rejects.toMatchObject({ code: 'FORBIDDEN' })
    await expect(author.publisher.create({ name: 'Nope publisher' })).rejects.toMatchObject({ code: 'FORBIDDEN' })
    await expect(section.publisher.updateSection({ publisherId, section: 'page', values: { trimWidthMm: 200, trimHeightMm: 280, bleedMm: 3 } }))
      .rejects.toMatchObject({ code: 'FORBIDDEN' })
    const list = await prod.publisher.list()
    expect(list.map(p => p.id)).toContain(publisherId)
  })

  it("can't reach another organisation's publisher or journal", async () => {
    await expect(outsider.publisher.byId({ id: publisherId })).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(outsider.publisher.settings({ publicationId: fx.publicationId })).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(outsider.setupFile.getUploadUrl({ publisherId, kind: 'LOGO', filename: 'x.png', size: 10 }))
      .rejects.toMatchObject({ code: 'NOT_FOUND' })
  })

  it('a production editor runs production but not peer review', async () => {
    const desk = await prisma.submission.create({
      data: { tenantId: fx.tenantId, publicationId: fx.publicationId, authorId: fx.authorId, title: 'Desk review submission for prod editor', keywords: ['t'], status: 'DESK_REVIEW' },
    })
    await expect(prod.submission.advanceStatus({ submissionId: desk.id, toStatus: 'PEER_REVIEW' }))
      .rejects.toMatchObject({ code: 'FORBIDDEN' })
    await expect(prod.submission.makeDecision({ submissionId: desk.id, decision: 'REJECT' } as never))
      .rejects.toMatchObject({ code: 'FORBIDDEN' })
  })
})

describe('production settings', () => {
  it('a journal inherits the publisher, overrides one section, and resets back', async () => {
    await prod.publisher.updateSection({
      publisherId, section: 'colour',
      values: { printColour: 'CMYK_REQUIRED', iccProfile: 'FOGRA51', customIccFileId: null },
    })
    let s = await prod.publisher.settings({ publicationId: fx.publicationId })
    expect(s.source.colour).toBe('publisher')
    expect(s.effective.colour.printColour).toBe('CMYK_REQUIRED')
    expect(s.source.artwork).toBe('default')
    expect(s.effective.artwork.photoMinDpi).toBe(300)

    await prod.publisher.updateSection({
      publicationId: fx.publicationId, section: 'colour',
      values: { printColour: 'RGB_ACCEPTED', iccProfile: 'SWOP', customIccFileId: null },
    })
    s = await prod.publisher.settings({ publicationId: fx.publicationId })
    expect(s.source.colour).toBe('journal')
    expect(s.effective.colour.iccProfile).toBe('SWOP')
    expect(Object.keys(s.stored)).toEqual(['colour'])

    await prod.publisher.resetSection({ publicationId: fx.publicationId, section: 'colour' })
    s = await prod.publisher.settings({ publicationId: fx.publicationId })
    expect(s.source.colour).toBe('publisher')
    expect(s.effective.colour.iccProfile).toBe('FOGRA51')

    const pub = await prod.publisher.byId({ id: publisherId })
    expect(pub.publications.find(j => j.id === fx.publicationId)?.overrides).toEqual([])
  })

  it('rejects invalid values', async () => {
    await expect(prod.publisher.updateSection({ publisherId, section: 'artwork', values: { photoMinDpi: 10, lineArtMinDpi: 600, acceptedFormats: ['TIFF'] } }))
      .rejects.toMatchObject({ code: 'BAD_REQUEST' })
    await expect(prod.publisher.updateSection({
      publisherId, section: 'licence',
      values: { allowed: ['CC_BY'], defaultLicence: 'CC0', copyrightHolder: 'AUTHORS', customHolder: '' },
    })).rejects.toMatchObject({ code: 'BAD_REQUEST', message: expect.stringMatching(/default licence/) })
    await expect(prod.publisher.updateSection({ publisherId, section: 'colour', values: { printColour: 'CMYK_REQUIRED', iccProfile: 'CUSTOM', customIccFileId: null } }))
      .rejects.toMatchObject({ code: 'BAD_REQUEST', message: expect.stringMatching(/ICC/) })
    await expect(prod.publisher.updateSection({ publisherId, section: 'typography', values: { bodyRegular: randomUUID(), bodyBold: null, bodyItalic: null, bodyBoldItalic: null } }))
      .rejects.toMatchObject({ code: 'BAD_REQUEST' })
  })
})

describe('setup files', () => {
  it('checks the real bytes, not just the extension', async () => {
    await expect(prod.setupFile.getUploadUrl({ publisherId, kind: 'FONT', filename: 'font.woff', size: 10 }))
      .rejects.toMatchObject({ code: 'BAD_REQUEST' })
    await expect(prod.setupFile.getUploadUrl({ issueId: randomUUID(), kind: 'FONT', filename: 'f.ttf', size: 10 }))
      .rejects.toMatchObject({ code: 'BAD_REQUEST' }) // fonts don't belong to issues
    await expect(upload(prod, { publisherId }, 'LOGO', 'logo.png', Buffer.from('definitely not a png file at all')))
      .rejects.toMatchObject({ code: 'BAD_REQUEST', message: expect.stringMatching(/doesn't look like/) })
    await expect(upload(prod, { publisherId }, 'ICC_PROFILE', 'p.icc', Buffer.alloc(128)))
      .rejects.toMatchObject({ code: 'BAD_REQUEST' })
  })

  it('a new logo replaces the old one', async () => {
    const first = await upload(prod, { publisherId }, 'LOGO', 'logo-a.png', PNG)
    const second = await upload(prod, { publisherId }, 'LOGO', 'logo-b.png', PNG)
    const logos = await prod.setupFile.list({ publisherId, kind: 'LOGO' })
    expect(logos.map(l => l.id)).toEqual([second.id])
    expect(await prisma.setupFile.findUnique({ where: { id: first.id } })).toBeNull()
  })

  it('an ICC profile in use cannot be deleted; fonts and profiles are staff-only', async () => {
    const icc = await upload(prod, { publisherId }, 'ICC_PROFILE', 'printer.icc', ICC)
    const font = await upload(prod, { publisherId }, 'FONT', 'Body-Regular.ttf', TTF)
    await prod.publisher.updateSection({ publisherId, section: 'colour', values: { printColour: 'CMYK_REQUIRED', iccProfile: 'CUSTOM', customIccFileId: icc.id } })
    // A journal sees its publisher's files and can pick them.
    const inherited = await prod.setupFile.list({ publicationId: fx.publicationId, kind: 'FONT', inherited: true })
    expect(inherited.map(f => f.id)).toContain(font.id)
    await prod.publisher.updateSection({ publicationId: fx.publicationId, section: 'typography', values: { bodyRegular: font.id, bodyBold: null, bodyItalic: null, bodyBoldItalic: null } })

    await expect(prod.setupFile.delete({ id: icc.id })).rejects.toMatchObject({ code: 'CONFLICT' })
    await expect(prod.setupFile.delete({ id: font.id })).rejects.toMatchObject({ code: 'CONFLICT' })
    await expect(author.setupFile.downloadUrl({ id: font.id })).rejects.toMatchObject({ code: 'FORBIDDEN' })
    expect(await author.setupFile.list({ publisherId })).not.toContainEqual(expect.objectContaining({ id: icc.id }))

    await prod.publisher.resetSection({ publisherId, section: 'colour' })
    await prod.setupFile.delete({ id: icc.id })
    await prod.publisher.resetSection({ publicationId: fx.publicationId, section: 'typography' })
  })

  it('authors get the author kit and the licences on offer', async () => {
    const kit = await upload(prod, { publicationId: fx.publicationId }, 'AUTHOR_KIT', 'template.txt', Buffer.from('Use the template.\n'))
    await prod.publisher.updateSection({
      publisherId, section: 'licence',
      values: { allowed: ['CC_BY', 'CC_BY_NC'], defaultLicence: 'CC_BY', copyrightHolder: 'PUBLISHER', customHolder: '' },
    })
    const info = await author.publisher.authorInfo({ publicationId: fx.publicationId })
    expect(info.licences.map(l => l.value)).toEqual(['CC_BY', 'CC_BY_NC'])
    expect(info.defaultLicence).toBe('CC_BY')
    expect(info.authorKit.map(f => f.id)).toContain(kit.id)
    expect((await author.setupFile.downloadUrl({ id: kit.id })).url).toMatch(/^http/)

    const draft = await prisma.submission.create({
      data: { tenantId: fx.tenantId, publicationId: fx.publicationId, authorId: fx.authorId, title: 'Licence enforcement draft submission', keywords: ['t'], status: 'DRAFT' },
    })
    await expect(author.submission.updateCompliance({ id: draft.id, licenseType: 'CC0' }))
      .rejects.toMatchObject({ code: 'BAD_REQUEST' })
    await author.submission.updateCompliance({ id: draft.id, licenseType: 'CC_BY_NC' })
    await prod.publisher.resetSection({ publisherId, section: 'licence' })
  })
})

describe('publisher-level defaults', () => {
  it('journal beats publisher beats organisation', async () => {
    const tag = randomUUID().slice(0, 6)
    const org = await prod.styleProfile.create({ name: `Org ${tag}`, manual: 'APA7', isDefault: true })
    expect((await defaultStyleProfile(prisma, fx.tenantId, fx.publicationId))?.id).toBe(org.id)
    const pub = await prod.styleProfile.create({ name: `Pub ${tag}`, manual: 'AMA11', isDefault: true, publisherId })
    expect((await defaultStyleProfile(prisma, fx.tenantId, fx.publicationId))?.id).toBe(pub.id)
    // Org default survives: defaults are cleared per scope only.
    expect((await prisma.styleProfile.findUnique({ where: { id: org.id } }))?.isDefault).toBe(true)
    const jrn = await prod.styleProfile.create({ name: `Jrn ${tag}`, manual: 'IEEE', isDefault: true, publicationId: fx.publicationId })
    expect((await defaultStyleProfile(prisma, fx.tenantId, fx.publicationId))?.id).toBe(jrn.id)
    const listed = await prod.styleProfile.list({ publisherId })
    expect(listed.map(p => p.id).sort()).toEqual([org.id, pub.id].sort())
  })
})

describe('public portal', () => {
  it("doesn't expose credentials, internal reports or co-author emails", async () => {
    const tenant = await prisma.tenant.findUniqueOrThrow({ where: { id: fx.tenantId } })
    await prisma.tenantSettings.upsert({
      where: { tenantId: fx.tenantId },
      create: { tenantId: fx.tenantId, crossrefLoginPassword: 'secret-crossref', luluClientSecret: 'secret-lulu' },
      update: { crossrefLoginPassword: 'secret-crossref', luluClientSecret: 'secret-lulu' },
    })
    const doi = `10.9999/test.${randomUUID().slice(0, 8)}`
    await prisma.submission.create({
      data: {
        tenantId: fx.tenantId, publicationId: fx.publicationId, authorId: fx.authorId,
        title: 'Published article for the portal test', keywords: ['t'], status: 'PUBLISHED', doi,
        licenseType: 'CC_BY', coAuthors: [{ name: 'Co Writer', email: 'private@example.org', affiliation: 'Uni' }] as never,
      },
    })
    const anon = makeCaller(null)
    const journal = await anon.portal.journal({ tenantSlug: tenant.slug })
    const article = await anon.portal.article({ tenantSlug: tenant.slug, doi })
    const list = await anon.portal.articles({ tenantSlug: tenant.slug })
    const all = JSON.stringify([journal, article, list])
    for (const secret of ['secret-crossref', 'secret-lulu', 'private@example.org'])
      expect(all).not.toContain(secret)
    expect(Object.keys(journal.settings ?? {}).sort()).toEqual(['logoUrl', 'primaryColor'])
    expect(article.coAuthors).toEqual([{ name: 'Co Writer', affiliation: 'Uni', orcid: null }])
    expect(article.licence?.label).toBe('CC BY 4.0')
    expect(article.copyright).toMatch(/^© \d{4} The Authors$/)
    expect(journal.publications.find(p => p.id === fx.publicationId)?.logoId).toBeTruthy() // the publisher's logo
  })

  it('serves only logos and covers publicly', async () => {
    const tenant = await prisma.tenant.findUniqueOrThrow({ where: { id: fx.tenantId } })
    const kit = await prisma.setupFile.findFirstOrThrow({ where: { tenantId: fx.tenantId, kind: 'AUTHOR_KIT' } })
    await expect(makeCaller(null).portal.imageUrl({ tenantSlug: tenant.slug, fileId: kit.id }))
      .rejects.toMatchObject({ code: 'NOT_FOUND' })
    // W20: a logo is served as the image type checked at upload.
    const logo = await prisma.setupFile.findFirstOrThrow({ where: { tenantId: fx.tenantId, kind: 'LOGO' } })
    const { url } = await makeCaller(null).portal.imageUrl({ tenantSlug: tenant.slug, fileId: logo.id })
    expect(new URL(url).searchParams.get('response-content-type')).toBe(logo.mimeType)
    expect(logo.mimeType).toMatch(/^image\//)
  })
})
