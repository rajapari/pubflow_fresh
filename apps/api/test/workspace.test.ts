// W1: the workspace shell. Done when each role in the matrix opens its
// stage's files in the right editor from its task list. One case per row of
// the roadmap's stage table, journal and book: the role's task list has the
// work, with the file at the matrix's level and the editor registered for
// its kind and format; opening it from there gives that editor at that
// level (the online editor in the matching mode, for manuscripts).
import { randomUUID } from 'node:crypto'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import {
  BOOK_ROLES, EDITOR_PLUGINS, FILE_KINDS, editorFor, browserLevel, editorMode,
  type Access, type EditorId, type FileKind, type StageRow, type UserRole,
} from '@pubflow/types'
import { prisma } from '../src/lib/prisma.js'
import { makeCaller, registerTestFileForCleanup, type TestUser } from './caller.js'

describe('the editor registry', () => {
  it('opens each kind of file in the editor registered for it', () => {
    expect(editorFor('manuscript', 'DOCX').id).toBe('onlyoffice')
    expect(editorFor('manuscript', 'odt').id).toBe('onlyoffice')
    expect(editorFor('manuscript', 'LATEX').id).toBe('file')
    expect(editorFor('manuscript', 'ZIP').id).toBe('file')
    expect(editorFor('manuscript', null).id).toBe('file')
    const byKind: Record<FileKind, EditorId> = {
      manuscript: 'file', master: 'master', artwork: 'images', cover: 'cover', proof: 'proof',
      template: 'template', epub: 'epub', index: 'none', metadata: 'metadata',
    }
    for (const kind of FILE_KINDS) expect(editorFor(kind).id).toBe(byKind[kind])
  })

  it('every kind has an editor, and each names the item that brings the full one', () => {
    for (const kind of FILE_KINDS) expect(EDITOR_PLUGINS.some(p => p.kinds.includes(kind) && !p.formats)).toBe(true)
    for (const p of EDITOR_PLUGINS) expect(p.fullEditor).toMatch(/^W\d+$/)
  })

  it('an editor never gives more than the matrix, and says when it gives less', () => {
    const office = editorFor('manuscript', 'DOCX'), proof = editorFor('proof')
    expect(browserLevel('suggest', office)).toBe('suggest')
    expect(browserLevel('read', office)).toBe('read')
    expect(browserLevel('edit', proof)).toBe('comment')
    expect(browserLevel('edit', editorFor('master'))).toBe('read')
  })
})

// ── Through the API ─────────────────────────────────────

const teardownSharedConnections = registerTestFileForCleanup()
const tag = `ws-${randomUUID().slice(0, 8)}`
let tenantId: string, journal: string, series: string
const users: Partial<Record<UserRole, TestUser>> = {}
const as = (role: UserRole) => makeCaller(users[role]!)

type Expect = { file: FileKind; access: Access; editor: EditorId; inBrowser?: Access }
type Case = {
  row: StageRow; flow: 'journal' | 'book'; role: UserRole; status: string; workflowKey: string
  format?: string; expect: Expect[]; assignment?: 'review' | 'copyedit' | 'proof'
}

const J = 'journal-article'
const CASES: Case[] = [
  // Journal
  { row: 'submission', flow: 'journal', role: 'AUTHOR', status: 'DRAFT', workflowKey: J, expect: [
    { file: 'manuscript', access: 'edit', editor: 'onlyoffice' }, { file: 'metadata', access: 'edit', editor: 'metadata', inBrowser: 'read' }] },
  { row: 'submission', flow: 'journal', role: 'SECTION_EDITOR', status: 'SUBMITTED', workflowKey: J, expect: [
    { file: 'manuscript', access: 'comment', editor: 'onlyoffice' }] },
  { row: 'peer-review', flow: 'journal', role: 'PEER_REVIEWER', status: 'PEER_REVIEW', workflowKey: J, assignment: 'review', expect: [
    { file: 'manuscript', access: 'read', editor: 'onlyoffice' }] },
  { row: 'revision', flow: 'journal', role: 'AUTHOR', status: 'REVISION_REQUIRED', workflowKey: J, format: 'LATEX', expect: [
    { file: 'manuscript', access: 'edit', editor: 'file', inBrowser: 'read' }] },
  { row: 'copyediting', flow: 'journal', role: 'COPY_EDITOR', status: 'COPY_EDITING', workflowKey: J, assignment: 'copyedit', expect: [
    { file: 'manuscript', access: 'suggest', editor: 'onlyoffice' }, { file: 'master', access: 'suggest', editor: 'master', inBrowser: 'read' }] },
  { row: 'artwork', flow: 'journal', role: 'ARTWORK_EDITOR', status: 'ARTWORK_PROCESSING', workflowKey: J, expect: [
    { file: 'artwork', access: 'edit', editor: 'images', inBrowser: 'read' }] },
  { row: 'typesetting', flow: 'journal', role: 'TYPESETTER', status: 'TYPESETTING', workflowKey: J, expect: [
    { file: 'manuscript', access: 'edit', editor: 'onlyoffice' }, { file: 'master', access: 'edit', editor: 'master', inBrowser: 'read' },
    { file: 'template', access: 'edit', editor: 'template', inBrowser: 'read' }] },
  { row: 'proofing', flow: 'journal', role: 'PROOF_READER', status: 'PROOF_REVIEW', workflowKey: J, assignment: 'proof', expect: [
    { file: 'proof', access: 'comment', editor: 'proof' }] },
  { row: 'proofing', flow: 'journal', role: 'AUTHOR', status: 'PROOF_REVIEW', workflowKey: J, assignment: 'proof', expect: [
    { file: 'proof', access: 'comment', editor: 'proof' }] },
  { row: 'publishing', flow: 'journal', role: 'PRODUCTION_EDITOR', status: 'APPROVED', workflowKey: J, expect: [
    { file: 'metadata', access: 'edit', editor: 'metadata', inBrowser: 'read' }, { file: 'master', access: 'edit', editor: 'master', inBrowser: 'read' }] },
  { row: 'print', flow: 'journal', role: 'PRODUCTION_EDITOR', status: 'APPROVED', workflowKey: J, expect: [
    { file: 'proof', access: 'comment', editor: 'proof' }] },
  { row: 'post-publication', flow: 'journal', role: 'RESEARCH_INTEGRITY_OFFICER', status: 'PUBLISHED', workflowKey: J, expect: [
    { file: 'master', access: 'edit', editor: 'master', inBrowser: 'read' }, { file: 'manuscript', access: 'edit', editor: 'onlyoffice' }] },
  // Book
  { row: 'commissioning', flow: 'book', role: 'ACQUISITIONS_EDITOR', status: 'DRAFT', workflowKey: 'book', expect: [
    { file: 'manuscript', access: 'edit', editor: 'onlyoffice' }, { file: 'metadata', access: 'edit', editor: 'metadata', inBrowser: 'read' }] },
  { row: 'commissioning', flow: 'book', role: 'SERIES_EDITOR', status: 'DRAFT', workflowKey: 'book', expect: [
    { file: 'manuscript', access: 'comment', editor: 'onlyoffice' }] },
  { row: 'submission', flow: 'book', role: 'CHAPTER_AUTHOR', status: 'DRAFT', workflowKey: 'chapter', expect: [
    { file: 'manuscript', access: 'edit', editor: 'onlyoffice' }] },
  { row: 'submission', flow: 'book', role: 'VOLUME_EDITOR', status: 'SUBMITTED', workflowKey: 'chapter', expect: [
    { file: 'manuscript', access: 'comment', editor: 'onlyoffice' }] },
  { row: 'peer-review', flow: 'book', role: 'SERIES_EDITOR', status: 'PEER_REVIEW', workflowKey: 'book', expect: [
    { file: 'manuscript', access: 'comment', editor: 'onlyoffice' }] },
  { row: 'revision', flow: 'book', role: 'AUTHOR', status: 'REVISION_REQUIRED', workflowKey: 'book', expect: [
    { file: 'manuscript', access: 'edit', editor: 'onlyoffice' }] },
  { row: 'copyediting', flow: 'book', role: 'PROJECT_EDITOR', status: 'COPY_EDITING', workflowKey: 'book', expect: [
    { file: 'master', access: 'suggest', editor: 'master', inBrowser: 'read' }, { file: 'proof', access: 'comment', editor: 'proof' }] },
  { row: 'artwork', flow: 'book', role: 'COVER_DESIGNER', status: 'ARTWORK_PROCESSING', workflowKey: 'book', expect: [
    { file: 'cover', access: 'edit', editor: 'cover', inBrowser: 'read' }] },
  { row: 'artwork', flow: 'book', role: 'RIGHTS_PERMISSIONS_MANAGER', status: 'ARTWORK_PROCESSING', workflowKey: 'book', expect: [
    { file: 'artwork', access: 'comment', editor: 'images', inBrowser: 'read' }] },
  { row: 'typesetting', flow: 'book', role: 'INDEXER', status: 'INDEXING', workflowKey: 'book', expect: [
    { file: 'index', access: 'edit', editor: 'none', inBrowser: 'none' }] },
  { row: 'proofing', flow: 'book', role: 'PROJECT_EDITOR', status: 'PROOF_REVIEW', workflowKey: 'book', expect: [
    { file: 'proof', access: 'comment', editor: 'proof' }] },
  { row: 'publishing', flow: 'book', role: 'TYPESETTER', status: 'APPROVED', workflowKey: 'book', expect: [
    { file: 'epub', access: 'edit', editor: 'epub', inBrowser: 'read' }] },
  { row: 'print', flow: 'book', role: 'COVER_DESIGNER', status: 'APPROVED', workflowKey: 'book', expect: [
    { file: 'cover', access: 'edit', editor: 'cover', inBrowser: 'read' }] },
  { row: 'marketing', flow: 'book', role: 'MARKETING_MANAGER', status: 'PUBLISHED', workflowKey: 'book', expect: [
    { file: 'metadata', access: 'suggest', editor: 'metadata', inBrowser: 'read' }] },
  { row: 'post-publication', flow: 'book', role: 'PROJECT_EDITOR', status: 'PUBLISHED', workflowKey: 'book', expect: [
    { file: 'master', access: 'edit', editor: 'master', inBrowser: 'read' }] },
]

const ROLES = [...new Set<UserRole>(['AUTHOR', 'PEER_REVIEWER', 'COPY_EDITOR', 'EDITOR_IN_CHIEF', 'PROOF_READER', ...CASES.map(c => c.role)])]

async function work(c: Pick<Case, 'role' | 'status' | 'workflowKey' | 'format' | 'assignment'>) {
  const book = c.workflowKey !== J
  // A chapter author writes their own chapter; everyone else's work is the author's.
  const authorId = (c.role === 'CHAPTER_AUTHOR' ? users.CHAPTER_AUTHOR : users.AUTHOR)!.id
  const sub = await prisma.submission.create({
    data: { tenantId, publicationId: book ? series : journal, authorId, workflowKey: c.workflowKey, status: c.status as never, title: `W ${c.status} ${tag} title`, keywords: ['k'] },
  })
  const format = c.format ?? 'DOCX'
  await prisma.manuscript.create({ data: { submissionId: sub.id, format: format as never, minioPath: 's3://x', minioKey: `${tag}/${sub.id}.${format.toLowerCase()}`, fileSizeBytes: 10, uploadedById: authorId } })
  await prisma.contentMaster.create({ data: { submissionId: sub.id, kind: book ? 'BITS' : 'JATS', status: 'COMPLETED', source: 'manuscript', version: 1, isLatest: true } as never })
  for (const assetType of ['FIGURE', 'COVER'] as const)
    await prisma.asset.create({ data: { submissionId: sub.id, uploadedById: authorId, filename: `${assetType}.png`, assetType, minioKey: `${tag}/${sub.id}-${assetType}.png`, mimeType: 'image/png', fileSizeBytes: 10 } })
  for (const fmt of ['PDF_PRINT', 'EPUB'] as const)
    await prisma.output.create({ data: { submissionId: sub.id, format: fmt, engine: 'PANDOC', minioKey: `${tag}/${sub.id}-${fmt}`, status: 'COMPLETED' } })
  // Book roles reach only the works they are assigned (X5).
  if ((BOOK_ROLES as readonly string[]).includes(c.role) && c.role !== 'CHAPTER_AUTHOR')
    await prisma.roleAssignment.create({ data: { tenantId, userId: users[c.role]!.id, submissionId: sub.id } })
  if (c.assignment === 'review') await prisma.review.create({ data: { submissionId: sub.id, reviewerId: users[c.role]!.id, status: 'IN_PROGRESS' } })
  if (c.assignment === 'proof') await prisma.proofReview.create({ data: { submissionId: sub.id, reviewerId: users[c.role]!.id } })
  // DEF-23: a copy editor sees the papers given to them.
  if (c.assignment === 'copyedit') await prisma.copyEdit.create({ data: { submissionId: sub.id, editorId: users[c.role]!.id } })
  return sub.id
}

beforeAll(async () => {
  tenantId = (await prisma.tenant.create({ data: { name: `T ${tag}`, slug: `t-${tag}` } })).id
  journal = (await prisma.publication.create({ data: { tenantId, title: `J ${tag}` } })).id
  series = (await prisma.publication.create({ data: { tenantId, title: `S ${tag}`, type: 'BOOK_SERIES' } })).id
  for (const role of ROLES) {
    const row = await prisma.user.create({ data: { tenantId, keycloakId: `kc-${tag}-${role}`, email: `${role.toLowerCase()}-${tag}@test.local`, role, status: 'ACTIVE' } })
    users[role] = { id: row.id, tenantId, role, email: row.email }
  }
})
afterAll(async () => {
  await prisma.submission.deleteMany({ where: { tenantId } })
  await prisma.tenant.deleteMany({ where: { id: tenantId } })
  await teardownSharedConnections()
})

describe('each role opens its stage\'s files in the right editor from its task list', () => {
  it('covers every row of the stage table that has a file to work on, for both workflows', () => {
    const covered = new Set(CASES.map(c => `${c.flow}:${c.row}`))
    for (const row of ['submission', 'peer-review', 'revision', 'copyediting', 'artwork', 'typesetting', 'proofing', 'publishing', 'print', 'post-publication'] as StageRow[])
      expect(covered.has(`journal:${row}`), `journal:${row}`).toBe(true)
    for (const row of ['commissioning', 'submission', 'peer-review', 'revision', 'copyediting', 'artwork', 'typesetting', 'proofing', 'publishing', 'print', 'marketing', 'post-publication'] as StageRow[])
      expect(covered.has(`book:${row}`), `book:${row}`).toBe(true)
  })

  for (const c of CASES) {
    it(`${c.flow} · ${c.row} · ${c.role} at ${c.status}`, async () => {
      const id = await work(c)
      const tasks = await as(c.role).workspace.tasks()
      const task = tasks.find(t => t.submissionId === id)
      expect(task, 'the work is on their task list').toBeDefined()
      expect(task!.rows).toContain(c.row)
      if (c.assignment) expect(task!.assignments.map(a => a.type)).toContain(c.assignment)
      for (const e of c.expect) {
        const listed = task!.files.find(f => f.file === e.file)
        expect(listed, `${e.file} is listed`).toMatchObject({ access: e.access, editor: e.editor, inBrowser: e.inBrowser ?? e.access })
        const opened = await as(c.role).workspace.open({ submissionId: id, file: e.file })
        expect(opened).toMatchObject({ file: e.file, access: e.access, editor: e.editor, inBrowser: e.inBrowser ?? e.access })
        expect(opened.work.id).toBe(id)
        if (e.editor === 'onlyoffice') {
          const ed = await as(c.role).submission.getManuscriptEditorUrl({ submissionId: id })
          expect(ed.access).toBe(e.access)
          const m = editorMode(e.access)
          expect(ed.config.editorConfig.mode).toBe(m.mode)
          expect(ed.config.document.permissions).toMatchObject({ edit: m.edit, review: m.review, comment: m.comment })
        }
      }
    })
  }
})

describe('what the shell lists and opens', () => {
  it('no task where the person only reads, and nothing beyond the manuscript and details to read', async () => {
    const id = await work({ role: 'COPY_EDITOR', status: 'PEER_REVIEW', workflowKey: J })
    expect((await as('COPY_EDITOR').workspace.tasks()).some(t => t.submissionId === id)).toBe(false)
    // DEF-23: a paper under review doesn't exist for a copy editor at all.
    await expect(as('COPY_EDITOR').workspace.open({ submissionId: id, file: 'master' })).rejects.toThrow(/nothing for you to do|NOT_FOUND|not found/i)
    await expect(as('COPY_EDITOR').workspace.open({ submissionId: id, file: 'manuscript' })).rejects.toThrow(/NOT_FOUND|not found/i)
  })

  it('a reviewer not assigned to the paper sees no task and cannot open it', async () => {
    const id = await work({ role: 'AUTHOR', status: 'PEER_REVIEW', workflowKey: J })
    expect((await as('PEER_REVIEWER').workspace.tasks()).some(t => t.submissionId === id)).toBe(false)
    await expect(as('PEER_REVIEWER').workspace.open({ submissionId: id, file: 'manuscript' })).rejects.toThrow()
  })

  it('a cover designer gets the cover and never the text', async () => {
    const id = await work({ role: 'COVER_DESIGNER', status: 'ARTWORK_PROCESSING', workflowKey: 'book' })
    const task = (await as('COVER_DESIGNER').workspace.tasks()).find(t => t.submissionId === id)!
    expect(task.files.map(f => f.file)).toEqual(['cover', 'metadata'])
    await expect(as('COVER_DESIGNER').workspace.open({ submissionId: id, file: 'manuscript' })).rejects.toThrow(/cannot open/)
    const cover = await as('COVER_DESIGNER').workspace.open({ submissionId: id, file: 'cover' })
    expect(cover.items).toEqual([expect.objectContaining({ assetType: 'COVER', url: expect.stringContaining('http') })])
  })

  it("an author's proof: only their own rounds", async () => {
    const id = await work({ role: 'AUTHOR', status: 'PROOF_REVIEW', workflowKey: J, assignment: 'proof' })
    await prisma.proofReview.create({ data: { submissionId: id, reviewerId: users.PROOF_READER!.id } })
    const mine = await as('AUTHOR').workspace.open({ submissionId: id, file: 'proof' })
    expect((mine.items as Array<{ mine: boolean }>).map(r => r.mine)).toEqual([true])
    const all = await as('PROOF_READER').workspace.open({ submissionId: id, file: 'proof' })
    expect((all.items as unknown[]).length).toBe(2)
  })

  it('rejected and withdrawn works are not tasks', async () => {
    const id = await work({ role: 'AUTHOR', status: 'WITHDRAWN', workflowKey: J })
    expect((await as('EDITOR_IN_CHIEF').workspace.tasks()).some(t => t.submissionId === id)).toBe(false)
    expect((await as('AUTHOR').workspace.tasks()).some(t => t.submissionId === id)).toBe(false)
  })
})
