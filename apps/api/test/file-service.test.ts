// W2: the file service. Done when two users cannot overwrite each other,
// every save appears in history, and restoring an old version regenerates
// outputs. Driven through the routers, the WOPI host (as Collabora would
// call it) and the save path the OnlyOffice callback uses.
import { randomUUID } from 'node:crypto'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'
import { prisma } from '../src/lib/prisma.js'
import { getMinio, getQueues, makeCaller, registerTestFileForCleanup, type TestUser } from './caller.js'
import { wopiRoutes, signWopiToken } from '../src/routes/wopi.js'
import { diffParagraphs, paragraphs, saveVersion } from '../src/lib/file-service.js'

const teardownSharedConnections = registerTestFileForCleanup()
const tag = `files-${randomUUID().slice(0, 8)}`
const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
let tenantId: string, journal: string
let app: FastifyInstance
const u: Record<string, TestUser> = {}
const call = (k: string) => makeCaller(u[k]!)

/** A .docx whose paragraphs are ``paras`` (stored, uncompressed ZIP). */
function docx(paras: string[]): Buffer {
  const xml = `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${paras.map(p => `<w:p><w:r><w:t xml:space="preserve">${p}</w:t></w:r></w:p>`).join('')}</w:body></w:document>`
  const files: Array<[string, Buffer]> = [['[Content_Types].xml', Buffer.from('<Types/>')], ['word/document.xml', Buffer.from(xml)]]
  const locals: Buffer[] = [], centrals: Buffer[] = []
  let offset = 0
  for (const [name, data] of files) {
    const n = Buffer.from(name)
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(n.length, 26)
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(n.length, 28); ch.writeUInt32LE(offset, 42)
    locals.push(lh, n, data); centrals.push(ch, n)
    offset += 30 + n.length + data.length
  }
  const cd = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(files.length, 8); eocd.writeUInt16LE(files.length, 10)
  eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, cd, eocd])
}

async function mkUser(role: string, label: string) {
  const row = await prisma.user.create({ data: { tenantId, keycloakId: `kc-${tag}-${label}`, email: `${label}-${tag}@test.local`, role: role as never, status: 'ACTIVE' } })
  u[label] = { id: row.id, tenantId, role: role as never, email: row.email }
  return row
}

async function work(status: string, paras = ['First paragraph.', 'Second paragraph.']) {
  const sub = await prisma.submission.create({
    data: { tenantId, publicationId: journal, authorId: u['author']!.id, status: status as never, title: `Work ${status} ${tag} title`, keywords: ['k'] },
  })
  const key = `${tenantId}/${sub.id}/v1-${randomUUID().slice(0, 6)}.docx`
  const body = docx(paras)
  await getMinio().putObject(key, body, DOCX_MIME)
  const ms = await prisma.manuscript.create({
    data: { submissionId: sub.id, format: 'DOCX', minioPath: `s3://x/${key}`, minioKey: key, fileSizeBytes: body.length, version: 1, isLatest: true, source: 'upload', stage: status, uploadedById: u['author']!.id, savedByRole: 'AUTHOR' },
  })
  return { id: sub.id, v1: ms.id }
}

async function upload(who: string, submissionId: string, body = docx(['Uploaded text.'])) {
  const { uploadId, key } = await call(who).submission.getUploadUrl({ submissionId, filename: 'new.docx', mimeType: DOCX_MIME, size: body.length })
  await getMinio().putObject(key, body, DOCX_MIME)
  return call(who).submission.confirmUpload({ submissionId, uploadId })
}

/** A save from an editor session that started at ``base`` (the OnlyOffice
 *  callback and WOPI PutFile both end here). */
async function editorSave(who: string, submissionId: string, base: string, paras: string[]) {
  const key = `${tenantId}/${submissionId}/edit-${randomUUID().slice(0, 6)}.docx`
  const body = docx(paras)
  await getMinio().putObject(key, body, DOCX_MIME)
  return saveVersion(prisma, getQueues(), {
    submissionId, key, size: body.length, format: 'DOCX', actor: { id: u[who]!.id, role: u[who]!.role },
    authorSide: false, source: 'editor', baseVersionId: base,
  })
}

const latest = (submissionId: string) => prisma.manuscript.findFirstOrThrow({ where: { submissionId, isLatest: true } })

beforeAll(async () => {
  tenantId = (await prisma.tenant.create({ data: { name: `T ${tag}`, slug: `t-${tag}` } })).id
  journal = (await prisma.publication.create({ data: { tenantId, title: `J ${tag}` } })).id
  for (const [role, label] of [['AUTHOR', 'author'], ['COPY_EDITOR', 'copyA'], ['COPY_EDITOR', 'copyB'], ['PRODUCTION_EDITOR', 'production'],
    ['TYPESETTER', 'typesetter'], ['PEER_REVIEWER', 'reviewer'], ['EDITOR_IN_CHIEF', 'chief']] as const) await mkUser(role, label)
  app = Fastify({ logger: false })
  app.decorate('minio', getMinio())
  app.decorate('queues', getQueues())
  await app.register(wopiRoutes)
  await app.ready()
})

afterAll(async () => {
  await app.close()
  await prisma.submission.deleteMany({ where: { tenantId } })
  await prisma.tenant.deleteMany({ where: { id: tenantId } })
  await teardownSharedConnections()
})

describe('every save appears in history', () => {
  it('uploads and editor saves are versions, with who, role, stage and how', async () => {
    const w = await work('COPY_EDITING')
    await upload('copyA', w.id)
    const v2 = await latest(w.id)
    await editorSave('copyA', w.id, v2.id, ['Edited text.'])
    const h = await call('production').file.history({ submissionId: w.id })
    expect(h.versions.map(v => [v.version, v.isLatest, v.source, v.stage, v.savedByRole, v.uploadedBy?.id])).toEqual([
      [3, true, 'editor', 'COPY_EDITING', 'COPY_EDITOR', u['copyA']!.id],
      [2, false, 'upload', 'COPY_EDITING', 'COPY_EDITOR', u['copyA']!.id],
      [1, false, 'upload', 'COPY_EDITING', 'AUTHOR', u['author']!.id],
    ])
    expect(h.versions[0]!.baseVersionId).toBe(v2.id)
    const log = await prisma.workflowLog.findMany({ where: { submissionId: w.id }, orderBy: { createdAt: 'asc' } })
    expect(log.map(l => l.note)).toEqual(['Uploaded a new version (version 2)', 'Saved in the editor (version 3)'])
  })

  it('double-blind reviewers do not get the history', async () => {
    const dbj = await prisma.publication.create({ data: { tenantId, title: `DB ${tag}`, doubleBlindReview: true } })
    const sub = await prisma.submission.create({ data: { tenantId, publicationId: dbj.id, authorId: u['author']!.id, status: 'PEER_REVIEW', title: `Blind ${tag} title here`, keywords: ['k'] } })
    await prisma.review.create({ data: { submissionId: sub.id, reviewerId: u['reviewer']!.id, status: 'IN_PROGRESS' } })
    await expect(call('reviewer').file.history({ submissionId: sub.id })).rejects.toMatchObject({ code: 'FORBIDDEN' })
  })
})

describe('two users cannot overwrite each other', () => {
  it('two editor sessions from the same version: the second is kept apart, the first stays in use', async () => {
    const w = await work('COPY_EDITING')
    const a = await editorSave('copyA', w.id, w.v1, ['A changed this.'])
    expect(a).toMatchObject({ latest: true, conflict: false })
    // Copy editor A saves again in the same session: a continuation.
    const a2 = await editorSave('copyA', w.id, w.v1, ['A changed this again.'])
    expect(a2).toMatchObject({ latest: true, conflict: false })
    const b = await editorSave('copyB', w.id, w.v1, ['B changed this from the old version.'])
    expect(b).toMatchObject({ latest: false, conflict: true })
    expect((await latest(w.id)).id).toBe(a2.manuscript.id)
    const kept = await prisma.manuscript.findUniqueOrThrow({ where: { id: b.manuscript.id } })
    expect(kept).toMatchObject({ conflict: true, isLatest: false, uploadedById: u['copyB']!.id })
  })

  it('a check-out stops everyone else uploading or editing, until it is checked back in', async () => {
    const w = await work('COPY_EDITING')
    await call('copyA').file.checkOut({ submissionId: w.id })
    await expect(upload('copyB', w.id)).rejects.toMatchObject({ code: 'CONFLICT', message: expect.stringMatching(/checked this file out/) })
    expect((await call('copyB').submission.getManuscriptEditorUrl({ submissionId: w.id })).access).toBe('read')
    // A save that arrives meanwhile from someone else is kept apart.
    expect(await editorSave('copyB', w.id, w.v1, ['Sneaked in.'])).toMatchObject({ latest: false, conflict: true })
    // The holder works as usual.
    expect(await upload('copyA', w.id)).toMatchObject({ version: 2 })
    await expect(call('copyB').file.checkIn({ submissionId: w.id })).rejects.toMatchObject({ code: 'FORBIDDEN' })
    await call('copyA').file.checkIn({ submissionId: w.id })
    expect(await upload('copyB', w.id)).toMatchObject({ version: 3 })
  })

  it('a check-out runs out, and a production editor can release one left behind', async () => {
    const w = await work('COPY_EDITING')
    await call('copyA').file.checkOut({ submissionId: w.id })
    await prisma.fileLock.updateMany({ where: { submissionId: w.id }, data: { expiresAt: new Date(Date.now() - 1000) } })
    expect(await upload('copyB', w.id)).toMatchObject({ version: 2 })
    await call('copyB').file.checkOut({ submissionId: w.id })
    await expect(call('production').file.checkIn({ submissionId: w.id })).resolves.toEqual({ released: true })
  })
})

describe('a WOPI editor (Collabora Online)', () => {
  const token = (who: string, submissionId: string, base: string) => signWopiToken({ u: u[who]!.id, t: tenantId, s: submissionId, b: base }).token
  const wopi = (method: 'GET' | 'POST', path: string, tok: string, headers: Record<string, string> = {}, payload?: Buffer) =>
    app.inject({ method, url: `/wopi/files/${path}?access_token=${encodeURIComponent(tok)}`, headers: { ...(payload ? { 'content-type': 'application/octet-stream' } : {}), ...headers }, payload })

  it('opens the latest version, with write access from the permission matrix', async () => {
    const w = await work('COPY_EDITING')
    const info = await wopi('GET', w.id, token('chief', w.id, w.v1))
    expect(info.statusCode).toBe(200)
    expect(info.json()).toMatchObject({ UserCanWrite: true, SupportsLocks: true, Version: '1' })
    // A copy editor works with tracked changes only: not a WOPI writer.
    expect((await wopi('GET', w.id, token('copyA', w.id, w.v1))).json()).toMatchObject({ UserCanWrite: false, ReadOnly: true })
    const file = await wopi('GET', `${w.id}/contents`, token('chief', w.id, w.v1))
    expect(paragraphs(file.rawPayload, 'DOCX')).toEqual(['First paragraph.', 'Second paragraph.'])
  })

  it('refuses a bad or expired token, and people who may not see the work', async () => {
    const w = await work('COPY_EDITING')
    expect((await wopi('GET', w.id, 'nonsense.token')).statusCode).toBe(404)
    const expired = signWopiToken({ u: u['chief']!.id, t: tenantId, s: w.id, b: w.v1 }, -1000).token
    expect((await wopi('GET', w.id, expired)).statusCode).toBe(404)
    // A token for another work does not open this one.
    const other = await work('COPY_EDITING')
    expect((await wopi('GET', w.id, token('chief', other.id, other.v1))).statusCode).toBe(404)
    // An unassigned reviewer.
    expect((await wopi('GET', w.id, token('reviewer', w.id, w.v1))).statusCode).toBe(404)
  })

  it('locks: one editor saves, another is refused with the lock in force', async () => {
    const w = await work('TYPESETTING')
    const chief = token('chief', w.id, w.v1), prod = token('production', w.id, w.v1)
    expect((await wopi('POST', w.id, chief, { 'x-wopi-override': 'LOCK', 'x-wopi-lock': 'lock-chief' })).statusCode).toBe(200)
    const refused = await wopi('POST', w.id, prod, { 'x-wopi-override': 'LOCK', 'x-wopi-lock': 'lock-prod' })
    expect(refused.statusCode).toBe(409)
    expect(refused.headers['x-wopi-lock']).toBe('lock-chief')
    const blocked = await wopi('POST', `${w.id}/contents`, prod, { 'x-wopi-override': 'PUT', 'x-wopi-lock': 'lock-prod' }, docx(['Overwrite!']))
    expect(blocked.statusCode).toBe(409)
    const put = await wopi('POST', `${w.id}/contents`, chief, { 'x-wopi-override': 'PUT', 'x-wopi-lock': 'lock-chief' }, docx(['Saved through WOPI.']))
    expect(put.statusCode).toBe(200)
    expect(put.headers['x-wopi-itemversion']).toBe('2')
    expect(await latest(w.id)).toMatchObject({ version: 2, source: 'editor', uploadedById: u['chief']!.id, baseVersionId: w.v1 })
    expect((await wopi('POST', w.id, chief, { 'x-wopi-override': 'GET_LOCK' })).headers['x-wopi-lock']).toBe('lock-chief')
    expect((await wopi('POST', w.id, chief, { 'x-wopi-override': 'UNLOCK', 'x-wopi-lock': 'lock-chief' })).statusCode).toBe(200)
    expect((await wopi('POST', w.id, prod, { 'x-wopi-override': 'LOCK', 'x-wopi-lock': 'lock-prod' })).statusCode).toBe(200)
  })

  it('the access token comes from file.wopiAccess', async () => {
    const w = await work('COPY_EDITING')
    const access = await call('chief').file.wopiAccess({ submissionId: w.id })
    expect(access.wopiSrc).toMatch(new RegExp(`/wopi/files/${w.id}$`))
    expect((await wopi('GET', w.id, access.accessToken)).json()).toMatchObject({ UserId: u['chief']!.id })
  })
})

describe('compare any two versions', () => {
  it('paragraph by paragraph, remembering what changed against the version before', async () => {
    const w = await work('COPY_EDITING', ['One.', 'Two.', 'Three.'])
    const s = await editorSave('copyA', w.id, w.v1, ['One.', 'Two, edited.', 'Three.', 'Four.'])
    const res = await call('production').file.compare({ fromId: w.v1, toId: s.manuscript.id })
    expect(res.parts).toEqual([
      { op: 'same', text: 'One.' }, { op: 'removed', text: 'Two.' }, { op: 'added', text: 'Two, edited.' },
      { op: 'same', text: 'Three.' }, { op: 'added', text: 'Four.' },
    ])
    expect(res.stats).toEqual({ added: 2, removed: 1, unchanged: 2 })
    expect((await prisma.manuscript.findUniqueOrThrow({ where: { id: s.manuscript.id } })).diffStats).toEqual(res.stats)
  })

  it('the diff keeps order through moves and repeated paragraphs', () => {
    // A paragraph moved to the front: added there, removed from the end.
    expect(diffParagraphs(['a', 'b', 'c'], ['c', 'a', 'b'])).toEqual([
      { op: 'added', text: 'c' }, { op: 'same', text: 'a' }, { op: 'same', text: 'b' }, { op: 'removed', text: 'c' },
    ])
    expect(diffParagraphs(['p', 'q', 'p'], ['p', 'p'])).toEqual([{ op: 'same', text: 'p' }, { op: 'removed', text: 'q' }, { op: 'same', text: 'p' }])
    expect(diffParagraphs(['x'], ['x'])).toEqual([{ op: 'same', text: 'x' }])
    expect(diffParagraphs([], ['new'])).toEqual([{ op: 'added', text: 'new' }])
  })
})

describe('restoring an old version', () => {
  it('is a new version, nothing lost; at typesetting it rebuilds the master and regenerates the outputs', async () => {
    const w = await work('TYPESETTING')
    // A master exists (typesetting started).
    await prisma.contentMaster.create({ data: { submissionId: w.id, kind: 'JATS', status: 'COMPLETED', source: 'manuscript', version: 1, isLatest: true } })
    const s = await editorSave('typesetter', w.id, w.v1, ['Typesetter changed it.'])
    const before = await prisma.contentMaster.count({ where: { submissionId: w.id } })
    const r = await call('production').file.restore({ manuscriptId: w.v1 })
    expect(r).toMatchObject({ version: 3, pendingApproval: false })
    expect(await latest(w.id)).toMatchObject({ version: 3, source: 'restore', restoredFromId: w.v1, uploadedById: u['production']!.id })
    expect(await prisma.manuscript.findUniqueOrThrow({ where: { id: s.manuscript.id } })).toMatchObject({ isLatest: false })
    const builds = await prisma.contentMaster.findMany({ where: { submissionId: w.id }, orderBy: { createdAt: 'desc' } })
    expect(builds.length).toBe(before + 1)
    expect(builds[0]).toMatchObject({ status: 'QUEUED', source: 'manuscript', note: 'Rebuilt from a new manuscript version' })
    const jobs = await getQueues().content.getJobs(['waiting', 'delayed', 'active'])
    const job = jobs.find(j => j.data.masterId === builds[0]!.id)
    expect(job?.data).toMatchObject({ action: 'build', generate: ['PDF_WEB', 'EPUB', 'HTML'] })
    await job?.remove()
  })

  it('an earlier master can be restored: built again from its XML, with its outputs', async () => {
    const w = await work('TYPESETTING')
    const old = await prisma.contentMaster.create({ data: { submissionId: w.id, kind: 'JATS', status: 'COMPLETED', source: 'manuscript', version: 1, isLatest: false, minioKey: `${tenantId}/${w.id}/master-v1.xml` } })
    await prisma.contentMaster.create({ data: { submissionId: w.id, kind: 'JATS', status: 'COMPLETED', source: 'edit', version: 2, isLatest: true } })
    const { masterId } = await call('production').content.restore({ masterId: old.id })
    const jobs = await getQueues().content.getJobs(['waiting', 'delayed', 'active'])
    const job = jobs.find(j => j.data.masterId === masterId)
    expect(job?.data).toMatchObject({ action: 'edit', editMinioKey: old.minioKey, editFormat: 'xml', generate: ['PDF_WEB', 'EPUB', 'HTML'] })
    expect(await prisma.contentMaster.findUniqueOrThrow({ where: { id: masterId } })).toMatchObject({ note: 'Restored version 1', status: 'QUEUED' })
    await job?.remove()
  })

  it("in production the author's restore waits for approval, like any new version of theirs", async () => {
    const w = await work('COPY_EDITING')
    await editorSave('copyA', w.id, w.v1, ['Copy edited.'])
    const r = await call('author').file.restore({ manuscriptId: w.v1 })
    expect(r).toMatchObject({ version: null, pendingApproval: true })
    expect((await latest(w.id)).source).toBe('editor')
  })

  it('people who may not replace the manuscript cannot restore', async () => {
    const w = await work('TYPESETTING')
    await editorSave('typesetter', w.id, w.v1, ['Changed.'])
    await expect(call('typesetter').file.restore({ manuscriptId: w.v1 })).rejects.toMatchObject({ code: 'FORBIDDEN' })
  })
})
