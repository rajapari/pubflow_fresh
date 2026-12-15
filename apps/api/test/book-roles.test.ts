// X5: book roles and the publisher manager. Each role is checked against
// its own rule (ROLE_RULES, UPLOAD_RIGHTS in packages/types/src/book-roles.ts)
// through the real routers and the scoped database client: what it sees, at
// which stages, what it may move on, upload and import, and that nothing
// outside its assignments exists for it.
import { randomUUID } from 'node:crypto'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import {
  BOOK_ROLES, ROLE_RULES, UPLOAD_RIGHTS, authorWritesAt, mayUploadVersion, roleSeesStage, stageOf, workflowFor,
  type BookRole,
} from '@pubflow/types'
import { prisma } from '../src/lib/prisma.js'
import { makeCaller, registerTestFileForCleanup, type TestUser } from './caller.js'
import { canAccessManuscript } from '../src/lib/submission-access.js'

const teardownSharedConnections = registerTestFileForCleanup()
const tag = `bookroles-${randomUUID().slice(0, 8)}`
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'

let tenantId: string
let p1: string, p2: string     // publishers
let s1: string, s2: string     // book series (one per publisher)
let j1: string                 // a journal of publisher 1
let authorId: string
const u: Record<string, TestUser> = {}
type Work = { id: string; label: string; publicationId: string; workflowKey: string; status: string; parentId: string | null }
const works: Work[] = []
const reach: Record<string, Set<string>> = {}   // role → work ids it is assigned to (with chapters)

const call = (k: string) => makeCaller(u[k]!)

async function mkUser(role: string, label: string) {
  const row = await prisma.user.create({
    data: { tenantId, keycloakId: `kc-${tag}-${label}`, email: `${label}-${tag}@test.local`, role: role as never, status: 'ACTIVE' },
  })
  u[label] = { id: row.id, tenantId, role: role as never, email: row.email }
  return row
}

async function mkWork(label: string, publicationId: string, workflowKey: string, status: string, parentId: string | null = null) {
  const row = await prisma.submission.create({
    data: {
      tenantId, publicationId, authorId, workflowKey, parentId, status: status as never,
      title: `${label} ${tag} work title`, keywords: ['k'], submittedAt: new Date(),
    },
  })
  const w = { id: row.id, label, publicationId, workflowKey, status, parentId }
  works.push(w)
  return w
}

const assign = (userId: string, scope: { publisherId?: string; publicationId?: string; submissionId?: string }) =>
  prisma.roleAssignment.create({ data: { tenantId, userId, ...scope } })

const S1_STATUSES = ['PROPOSAL_REVIEW', 'CONTRACT', 'MANUSCRIPT_DELIVERY', 'COPY_EDITING', 'TYPESETTING', 'INDEXING', 'FINAL_PROOFS', 'PUBLISHED']

/** What the rule says this role should see. */
function expectedVisible(role: BookRole): string[] {
  const rule = ROLE_RULES[role]
  return works.filter(w => {
    const inReach = rule.scope === 'publisher' ? [s1, j1].includes(w.publicationId)
      : rule.scope === 'series' ? w.publicationId === s1
      : reach[role]!.has(w.id) || (w.parentId !== null && reach[role]!.has(w.parentId))
    const kind = rule.works === 'all' || w.workflowKey !== 'journal-article'
    return inReach && kind && roleSeesStage(role, w.status)
  }).map(w => w.id).sort()
}

beforeAll(async () => {
  const tenant = await prisma.tenant.create({ data: { name: `T ${tag}`, slug: `t-${tag}` } })
  tenantId = tenant.id
  p1 = (await prisma.publisher.create({ data: { tenantId, name: `Press One ${tag}` } })).id
  p2 = (await prisma.publisher.create({ data: { tenantId, name: `Press Two ${tag}` } })).id
  s1 = (await prisma.publication.create({ data: { tenantId, title: `Series One ${tag}`, type: 'BOOK_SERIES', publisherId: p1 } })).id
  s2 = (await prisma.publication.create({ data: { tenantId, title: `Series Two ${tag}`, type: 'BOOK_SERIES', publisherId: p2 } })).id
  j1 = (await prisma.publication.create({ data: { tenantId, title: `Journal One ${tag}`, type: 'JOURNAL', publisherId: p1 } })).id
  authorId = (await mkUser('AUTHOR', 'author')).id
  await mkUser('EDITOR_IN_CHIEF', 'chief')

  for (const st of S1_STATUSES) await mkWork(`book-${st}`, s1, 'book', st)
  const vol = await mkWork('volume', s1, 'edited-volume', 'CHAPTERS_IN_PROGRESS')
  const c1 = await mkWork('chapter-review', s1, 'chapter', 'PEER_REVIEW', vol.id)
  await mkWork('chapter-copyedit', s1, 'chapter', 'COPY_EDITING', vol.id)
  const c3 = await mkWork('chapter-revision', s1, 'chapter', 'REVISION_REQUIRED', vol.id)
  await mkWork('article', j1, 'journal-article', 'PEER_REVIEW')
  await mkWork('other-press-book', s2, 'book', 'COPY_EDITING')

  for (const role of BOOK_ROLES) {
    const user = await mkUser(role, role)
    reach[role] = new Set()
    const scope = ROLE_RULES[role].scope
    if (scope === 'publisher') await assign(user.id, { publisherId: p1 })
    else if (scope === 'series') await assign(user.id, { publicationId: s1 })
    else if (scope === 'book') {
      for (const w of works.filter(x => x.publicationId === s1 && x.parentId === null)) {
        await assign(user.id, { submissionId: w.id })
        reach[role]!.add(w.id)
      }
    } else {
      for (const w of [c1, c3]) { await assign(user.id, { submissionId: w.id }); reach[role]!.add(w.id) }
    }
  }
  await mkUser('PROJECT_EDITOR', 'unassigned')
})

afterAll(async () => {
  await prisma.submission.deleteMany({ where: { tenantId } })
  await prisma.tenant.deleteMany({ where: { id: tenantId } })
  await teardownSharedConnections()
})

describe.each(BOOK_ROLES.map(r => [r]))('%s', (role) => {
  const rule = ROLE_RULES[role as BookRole]

  it('sees exactly the works and stages its rule allows', async () => {
    const res = await call(role).submission.list({ limit: 100 })
    expect(res.submissions.map(s => s.id).sort()).toEqual(expectedVisible(role as BookRole))
  })

  it('finds nothing outside its assignments', async () => {
    const other = works.find(w => w.label === 'other-press-book')!
    await expect(call(role).submission.byId({ id: other.id })).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })

  it('moves works on only through the phases its rule names', async () => {
    for (const [status, to, phase] of [['CONTRACT', 'MANUSCRIPT_DELIVERY', 'editorial'], ['INDEXING', 'FINAL_PROOFS', 'production']] as const) {
      const w = await mkWork(`move-${role}-${status}`, s1, 'book', status)
      if (rule.scope === 'book') {
        await assign(u[role]!.id, { submissionId: w.id })
        reach[role]!.add(w.id)
      }
      const allowed = (rule.moves as readonly string[]).includes(phase) && roleSeesStage(role as BookRole, status)
      const attempt = call(role).submission.advanceStatus({ submissionId: w.id, toStatus: to })
      if (allowed) {
        await expect(attempt).resolves.toBeTruthy()
        w.status = to
      } else await expect(attempt).rejects.toMatchObject({ code: expect.stringMatching(/FORBIDDEN|NOT_FOUND/) })
    }
  })

  it('uploads a new manuscript version only where UPLOAD_RIGHTS lets it', async () => {
    const visible = new Set(expectedVisible(role as BookRole))
    for (const w of works.filter(x => x.publicationId === s1)) {
      const may = visible.has(w.id)
        && mayUploadVersion(role as BookRole, w.status, authorWritesAt(workflowFor(w.workflowKey), w.status))
      const attempt = call(role).submission.getUploadUrl({ submissionId: w.id, filename: 'm.docx', mimeType: DOCX, size: 100 })
      if (may) await expect(attempt, `${w.label}`).resolves.toMatchObject({ uploadId: expect.any(String) })
      else await expect(attempt, `${w.label}`).rejects.toMatchObject({ code: expect.stringMatching(/FORBIDDEN|NOT_FOUND/) })
    }
  })

  it('bulk imports only if UPLOAD_RIGHTS says so', async () => {
    const attempt = call(role).structureImport.formats()
    if (UPLOAD_RIGHTS[role as BookRole].bulkImport) await expect(attempt).resolves.toBeTruthy()
    else await expect(attempt).rejects.toMatchObject({ code: 'FORBIDDEN' })
  })

  it('opens manuscripts only if its rule says so', async () => {
    const id = expectedVisible(role as BookRole)[0]
    if (!id) return
    const sub = await prisma.submission.findUniqueOrThrow({ where: { id }, select: { id: true, authorId: true } })
    expect(await canAccessManuscript(prisma, u[role]!, sub)).toBe(rule.manuscripts)
  })
})

describe('reach and boundaries', () => {
  it('a book role with no assignment sees nothing', async () => {
    expect((await call('unassigned').submission.list({ limit: 100 })).total).toBe(0)
  })

  it('production-side roles get no reviews; the publisher manager does', async () => {
    const w = works.find(x => x.label === 'book-COPY_EDITING')!
    const reviewer = await mkUser('PEER_REVIEWER', 'reader')
    await prisma.review.create({ data: { submissionId: w.id, reviewerId: reviewer.id, status: 'SUBMITTED' } })
    expect((await call('PROJECT_EDITOR').submission.byId({ id: w.id })).reviews).toEqual([])
    expect((await call('PUBLISHER_MANAGER').submission.byId({ id: w.id })).reviews).toHaveLength(1)
  })

  it('a royalties manager sees the book, not its files or history', async () => {
    const w = works.find(x => x.label === 'book-PUBLISHED')!
    const sub = await call('ROYALTIES_MANAGER').submission.byId({ id: w.id })
    expect(sub.title).toContain('book-PUBLISHED')
    expect([sub.manuscripts, sub.outputs, sub.workflowLogs]).toEqual([[], [], []])
  })

  it('roles that do not write cannot start a submission; the publisher manager can', async () => {
    for (const role of ['SERIES_EDITOR', 'CHAPTER_AUTHOR', 'PROJECT_EDITOR', 'INDEXER', 'COVER_DESIGNER', 'RIGHTS_PERMISSIONS_MANAGER', 'ROYALTIES_MANAGER'])
      await expect(call(role).submission.create({ publicationId: s1, title: 'A new book of mine here', keywords: ['books'], coAuthors: [] } as never))
        .rejects.toMatchObject({ code: 'FORBIDDEN' })
    const made = await call('PUBLISHER_MANAGER').submission.create({ publicationId: s1, title: 'A new book of the press', keywords: ['books'], coAuthors: [] } as never)
    expect(made.publicationId).toBe(s1)
    await expect(call('PUBLISHER_MANAGER').submission.create({ publicationId: s2, title: 'Not my press at all', keywords: ['books'], coAuthors: [] } as never))
      .rejects.toMatchObject({ code: 'NOT_FOUND' })
  })

  it('a project editor does not run journal issues', async () => {
    await expect(call('PROJECT_EDITOR').issue.create({ publicationId: s1, year: 2026 } as never)).rejects.toMatchObject({ code: 'FORBIDDEN' })
  })

  it('a cover designer uploads covers only', async () => {
    const w = works.find(x => x.label === 'book-TYPESETTING')!
    const cover = { submissionId: w.id, filename: 'cover.png', mimeType: 'image/png', size: 100 }
    await expect(call('COVER_DESIGNER').asset.getUploadUrl({ ...cover, assetType: 'COVER' } as never)).resolves.toBeTruthy()
    await expect(call('COVER_DESIGNER').asset.getUploadUrl({ ...cover, assetType: 'FIGURE' } as never)).rejects.toMatchObject({ code: 'FORBIDDEN' })
  })

  it('typeset outputs are for production staff and indexers, not authors', async () => {
    const w = works.find(x => x.label === 'book-INDEXING')!
    await expect(call('INDEXER').typesetting.listOutputs({ submissionId: w.id })).resolves.toEqual([])
    await expect(call('author').typesetting.listOutputs({ submissionId: w.id })).rejects.toMatchObject({ code: 'FORBIDDEN' })
  })

  it('a rights and permissions manager may record cleared permissions', async () => {
    const w = works.find(x => x.label === 'book-COPY_EDITING')!
    await prisma.submission.update({ where: { id: w.id }, data: { permissionsReport: { items: [{ key: 'fig1', label: 'Figure 1' }] } } })
    await expect(call('RIGHTS_PERMISSIONS_MANAGER').asset.clearPermission({ submissionId: w.id, key: 'fig1', cleared: true }))
      .resolves.toBeTruthy()
    await expect(call('INDEXER').asset.clearPermission({ submissionId: w.id, key: 'fig1', cleared: true }))
      .rejects.toMatchObject({ code: 'FORBIDDEN' })
  })
})

describe('bulk import by a publisher manager', () => {
  const BOOK = `<book><book-meta><book-title-group><book-title>An Imported Monograph</book-title></book-title-group>
    <contrib-group><contrib contrib-type="author"><name><surname>Okafor</surname><given-names>Ada</given-names></name></contrib></contrib-group>
    <isbn publication-format="print">978-3-16-148410-0</isbn></book-meta><book-body>
    <book-part book-part-type="chapter" id="c1"><book-part-meta><title-group><title>One</title></title-group></book-part-meta></book-part>
  </book-body></book>`
  const files = [{ name: 'book.xml', content: BOOK }]

  it('imports into their own publisher, not another', async () => {
    const pm = call('PUBLISHER_MANAGER')
    const preview = await pm.structureImport.preview({ files, publicationType: 'BOOK' })
    await expect(pm.structureImport.commit({ newPublication: { title: 'Another press list', type: 'BOOK', publisherId: p2 }, structure: preview.structure }))
      .rejects.toMatchObject({ code: 'FORBIDDEN' })
    await expect(pm.structureImport.commit({ newPublication: { title: 'No press list', type: 'BOOK' }, structure: preview.structure }))
      .rejects.toMatchObject({ code: 'FORBIDDEN' })
    await expect(pm.structureImport.preview({ files, publicationId: s2 })).rejects.toMatchObject({ code: 'NOT_FOUND' })
    const res = await pm.structureImport.commit({ newPublication: { title: 'Press One new list', type: 'BOOK', publisherId: p1 }, structure: preview.structure })
    expect(res.created).toBeGreaterThan(0)
    expect((await prisma.publication.findUniqueOrThrow({ where: { id: res.publicationId } })).publisherId).toBe(p1)
  })
})

describe('assignments', () => {
  it('the editor-in-chief assigns any role to the kind of thing it works on', async () => {
    const person = await mkUser('INDEXER', 'newIndexer')
    const book = works.find(x => x.label === 'book-INDEXING')!
    await expect(call('chief').roleAssignment.assign({ userId: person.id, submissionId: book.id })).resolves.toMatchObject({ id: expect.any(String) })
    // An indexer works on a book, not a publisher or a chapter.
    await expect(call('chief').roleAssignment.assign({ userId: person.id, publisherId: p1 })).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    const chapter = works.find(x => x.label === 'chapter-review')!
    await expect(call('chief').roleAssignment.assign({ userId: person.id, submissionId: chapter.id })).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    // Book roles are not for journal articles.
    const article = works.find(x => x.label === 'article')!
    await expect(call('chief').roleAssignment.assign({ userId: person.id, submissionId: article.id })).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    // …and only people with a book role are assigned.
    await expect(call('chief').roleAssignment.assign({ userId: u['author']!.id, submissionId: book.id })).rejects.toMatchObject({ code: 'BAD_REQUEST' })
  })

  it('a publisher manager assigns within their own publisher only', async () => {
    const acq = await mkUser('ACQUISITIONS_EDITOR', 'newAcq')
    await expect(call('PUBLISHER_MANAGER').roleAssignment.assign({ userId: acq.id, publicationId: s1 })).resolves.toBeTruthy()
    await expect(call('PUBLISHER_MANAGER').roleAssignment.assign({ userId: acq.id, publicationId: s2 })).rejects.toMatchObject({ code: 'NOT_FOUND' })
    const rights = await mkUser('RIGHTS_PERMISSIONS_MANAGER', 'newRights')
    await expect(call('PUBLISHER_MANAGER').roleAssignment.assign({ userId: rights.id, publisherId: p2 })).rejects.toMatchObject({ code: 'FORBIDDEN' })
  })

  it('a volume editor assigns chapter authors to their chapters, nothing else', async () => {
    const ca = await mkUser('CHAPTER_AUTHOR', 'newChapterAuthor')
    const chapter = works.find(x => x.label === 'chapter-copyedit')!
    await expect(call('VOLUME_EDITOR').roleAssignment.assign({ userId: ca.id, submissionId: chapter.id })).resolves.toBeTruthy()
    const pe = await mkUser('PROJECT_EDITOR', 'newProject')
    const book = works.find(x => x.label === 'book-COPY_EDITING')!
    await expect(call('VOLUME_EDITOR').roleAssignment.assign({ userId: pe.id, submissionId: book.id })).rejects.toMatchObject({ code: 'FORBIDDEN' })
  })

  it('a project editor assigns the indexer and cover designer of their book', async () => {
    const cd = await mkUser('COVER_DESIGNER', 'newCover')
    const mine = works.find(x => x.label === 'book-TYPESETTING')!
    const theirs = works.find(x => x.label === 'other-press-book')!
    await expect(call('PROJECT_EDITOR').roleAssignment.assign({ userId: cd.id, submissionId: mine.id })).resolves.toBeTruthy()
    await expect(call('PROJECT_EDITOR').roleAssignment.assign({ userId: cd.id, submissionId: theirs.id })).rejects.toMatchObject({ code: 'NOT_FOUND' })
    const list = await call('PROJECT_EDITOR').roleAssignment.list()
    expect(list.some(r => r.user.id === cd.id && r.submission?.id === mine.id)).toBe(true)
  })

  it('removing an assignment takes the access away', async () => {
    const ix = await mkUser('INDEXER', 'goneIndexer')
    const book = works.find(x => x.label === 'book-INDEXING')!
    const { id } = await call('chief').roleAssignment.assign({ userId: ix.id, submissionId: book.id })
    expect((await call('goneIndexer').submission.list({ limit: 100 })).submissions.map(s => s.id)).toContain(book.id)
    await call('chief').roleAssignment.remove({ id })
    expect((await call('goneIndexer').submission.list({ limit: 100 })).total).toBe(0)
  })

  it('people without a role to give cannot assign or list assignments', async () => {
    await expect(call('INDEXER').roleAssignment.list()).rejects.toMatchObject({ code: 'FORBIDDEN' })
    await expect(call('author').roleAssignment.assign({ userId: u['INDEXER']!.id, submissionId: works[0]!.id })).rejects.toMatchObject({ code: 'FORBIDDEN' })
  })
})

it('the stage rules agree with the workflows (every listed stage exists in a book workflow)', () => {
  for (const role of BOOK_ROLES) {
    const s = ROLE_RULES[role].stages
    if (s === 'all') continue
    for (const st of s) expect(['book', 'edited-volume', 'chapter', 'textbook'].some(k => stageOf(workflowFor(k), st)), `${role} ${st}`).toBe(true)
  }
})
