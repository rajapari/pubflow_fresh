// From production on (with the vendor, from copyediting), the author's
// side cannot replace the manuscript on their own: a new version waits for
// a production editor or the publisher manager to approve it (user
// decision 2026-12-15). Staff uploads in production are not affected.
import { randomUUID } from 'node:crypto'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { prisma } from '../src/lib/prisma.js'
import { getMinio, makeCaller, registerTestFileForCleanup, type TestUser } from './caller.js'

const teardownSharedConnections = registerTestFileForCleanup()
const tag = `approval-${randomUUID().slice(0, 8)}`
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'

let tenantId: string, p1: string, p2: string, pub1: string
const u: Record<string, TestUser> = {}
const call = (k: string) => makeCaller(u[k]!)

function tinyDocx(): Buffer {
  const name = Buffer.from('word/document.xml')
  const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(name.length, 26)
  const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(name.length, 28)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(1, 8); eocd.writeUInt16LE(1, 10)
  eocd.writeUInt32LE(ch.length + name.length, 12); eocd.writeUInt32LE(lh.length + name.length, 16)
  return Buffer.concat([lh, name, ch, name, eocd])
}

async function mkUser(role: string, label: string, vendorId: string | null = null) {
  const row = await prisma.user.create({
    data: { tenantId, keycloakId: `kc-${tag}-${label}`, email: `${label}-${tag}@test.local`, role: role as never, status: 'ACTIVE', vendorId },
  })
  u[label] = { id: row.id, tenantId, role: role as never, email: row.email, vendorId }
  return row
}

async function paper(status: string, authorLabel = 'author') {
  const sub = await prisma.submission.create({
    data: { tenantId, publicationId: pub1, authorId: u[authorLabel]!.id, title: `Paper ${status} ${tag} long title`, keywords: ['k'], status: status as never },
  })
  await prisma.manuscript.create({
    data: { submissionId: sub.id, format: 'DOCX', minioPath: 's3://x', minioKey: `${tag}/${sub.id}/v1.docx`, fileSizeBytes: 10, version: 1, isLatest: true },
  })
  return sub.id
}

async function upload(who: string, submissionId: string) {
  const body = tinyDocx()
  const { uploadId, key } = await call(who).submission.getUploadUrl({ submissionId, filename: 'new.docx', mimeType: DOCX, size: body.length })
  const minio = getMinio()
  await minio.client.putObject(minio.bucket, key, body, body.length)
  return call(who).submission.confirmUpload({ submissionId, uploadId })
}

const latest = (submissionId: string) => prisma.manuscript.findFirstOrThrow({ where: { submissionId, isLatest: true } })

beforeAll(async () => {
  tenantId = (await prisma.tenant.create({ data: { name: `T ${tag}`, slug: `t-${tag}` } })).id
  p1 = (await prisma.publisher.create({ data: { tenantId, name: `Press A ${tag}` } })).id
  p2 = (await prisma.publisher.create({ data: { tenantId, name: `Press B ${tag}` } })).id
  const vendor = await prisma.vendor.create({ data: { tenantId, name: `Vendor ${tag}` } })
  pub1 = (await prisma.publication.create({ data: { tenantId, title: `Journal ${tag}`, publisherId: p1, vendorId: vendor.id } })).id
  await mkUser('AUTHOR', 'author')
  await mkUser('PRODUCTION_EDITOR', 'production')
  await mkUser('PRODUCTION_EDITOR', 'productionAuthor')
  await mkUser('SECTION_EDITOR', 'section')
  await mkUser('VENDOR_MANAGER', 'vendorPm', vendor.id)
  await mkUser('COPY_EDITOR', 'vendorCopy', vendor.id)
  const pm = await mkUser('PUBLISHER_MANAGER', 'pm')
  await prisma.roleAssignment.create({ data: { tenantId, userId: pm.id, publisherId: p1 } })
  const otherPm = await mkUser('PUBLISHER_MANAGER', 'otherPm')
  await prisma.roleAssignment.create({ data: { tenantId, userId: otherPm.id, publisherId: p2 } })
})

afterAll(async () => {
  await prisma.submission.deleteMany({ where: { tenantId } })
  await prisma.tenant.deleteMany({ where: { id: tenantId } })
  await teardownSharedConnections()
})

describe('an author replacing the manuscript', () => {
  it('before production: the new version is in use at once', async () => {
    const id = await paper('REVISION_REQUIRED')
    expect(await upload('author', id)).toMatchObject({ pendingApproval: false, version: 2 })
    expect((await latest(id)).version).toBe(2)
  })

  it.each(['ACCEPTED', 'COPY_EDITING', 'TYPESETTING', 'PROOF_REVIEW', 'APPROVED'])('at %s: it waits for approval; the manuscript in use stays', async (status) => {
    const id = await paper(status)
    expect(await upload('author', id)).toMatchObject({ pendingApproval: true, version: null })
    expect((await latest(id)).version).toBe(1)
    const proposed = await prisma.manuscript.findFirstOrThrow({ where: { submissionId: id, approvalStatus: 'PENDING' } })
    expect(proposed).toMatchObject({ isLatest: false, version: 0, uploadedById: u['author']!.id })
    const log = await prisma.workflowLog.findFirst({ where: { submissionId: id }, orderBy: { createdAt: 'desc' } })
    expect(log?.note).toMatch(/waiting for the production editor or publisher manager/)
  })
})

describe('staff uploads in production', () => {
  it("a vendor's copy editor and the production editor upload directly", async () => {
    const id = await paper('COPY_EDITING')
    // DEF-23: the copy editor sees the paper once it is given to them.
    await prisma.copyEdit.create({ data: { submissionId: id, editorId: u['vendorCopy']!.id } })
    expect(await upload('vendorCopy', id)).toMatchObject({ pendingApproval: false, version: 2 })
    expect(await upload('production', id)).toMatchObject({ pendingApproval: false, version: 3 })
  })
})

describe('approving a proposed version', () => {
  async function proposed(status = 'COPY_EDITING', authorLabel = 'author') {
    const id = await paper(status, authorLabel)
    const { manuscriptId } = await upload(authorLabel, id)
    return { id, manuscriptId }
  }

  it('a production editor approves: it becomes the version in use', async () => {
    const { id, manuscriptId } = await proposed()
    await expect(call('production').submission.decideManuscriptVersion({ manuscriptId, approve: true })).resolves.toEqual({ approved: true })
    expect(await latest(id)).toMatchObject({ id: manuscriptId, version: 2, approvalStatus: 'APPROVED', decidedById: u['production']!.id })
    expect(await prisma.manuscript.count({ where: { submissionId: id, isLatest: true } })).toBe(1)
    // Decided once only.
    await expect(call('production').submission.decideManuscriptVersion({ manuscriptId, approve: false })).rejects.toMatchObject({ code: 'BAD_REQUEST' })
  })

  it("the publisher manager of the work's publisher approves; another publisher's cannot", async () => {
    const { manuscriptId } = await proposed()
    await expect(call('otherPm').submission.decideManuscriptVersion({ manuscriptId, approve: true })).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(call('pm').submission.decideManuscriptVersion({ manuscriptId, approve: true })).resolves.toEqual({ approved: true })
  })

  it('declining keeps the manuscript in use, with the reason', async () => {
    const { id, manuscriptId } = await proposed('TYPESETTING')
    await call('production').submission.decideManuscriptVersion({ manuscriptId, approve: false, note: 'Send the change as a proof correction' })
    expect((await latest(id)).version).toBe(1)
    expect(await prisma.manuscript.findUniqueOrThrow({ where: { id: manuscriptId } }))
      .toMatchObject({ approvalStatus: 'DECLINED', isLatest: false, decisionNote: 'Send the change as a proof correction' })
  })

  it('vendors, section editors and the author cannot approve', async () => {
    const { manuscriptId } = await proposed()
    for (const who of ['vendorPm', 'vendorCopy', 'section', 'author'])
      await expect(call(who).submission.decideManuscriptVersion({ manuscriptId, approve: true }), who).rejects.toMatchObject({ code: 'FORBIDDEN' })
  })

  it('a production editor cannot approve a new version of their own paper', async () => {
    const { manuscriptId } = await proposed('COPY_EDITING', 'productionAuthor')
    await expect(call('productionAuthor').submission.decideManuscriptVersion({ manuscriptId, approve: true })).rejects.toMatchObject({ code: 'FORBIDDEN' })
    await expect(call('production').submission.decideManuscriptVersion({ manuscriptId, approve: true })).resolves.toEqual({ approved: true })
  })

  it('the versions list shows a proposed version first, with who uploaded it', async () => {
    const { id, manuscriptId } = await proposed()
    const versions = await call('production').submission.getManuscriptVersions({ submissionId: id })
    expect(versions[0]).toMatchObject({ id: manuscriptId, approvalStatus: 'PENDING', uploadedBy: { email: u['author']!.email } })
  })
})
