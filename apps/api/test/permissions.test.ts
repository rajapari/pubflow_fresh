// W19: the permission matrix by role, stage and file type. The expected
// cells below are written by hand from the roadmap's "Who uses which
// workspace, stage by stage" table (section W), one block per row, for the
// journal and the book workflow; the matrix (packages/types/src/permissions.ts)
// must give exactly these levels. Then the same levels through the API: the
// online editor's mode, and permissions.forSubmission with real scoping.
import { randomUUID } from 'node:crypto'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import {
  STAGE_ROWS, WORKFLOWS, editorMode, fileAccess, rowsFor, type Access, type FileKind, type StageRow, type UserRole,
} from '@pubflow/types'
import { prisma } from '../src/lib/prisma.js'
import { makeCaller, registerTestFileForCleanup, type TestUser } from './caller.js'

type Cell = [role: UserRole, file: FileKind, level: Access, own?: boolean]
type RowCase = { status: string; workflowKey: string; cells: Cell[] }

// Rows the journal workflow has no stage for: commissioning (a special
// issue's proposal is a form, not a submission's file).
const EXPECTED: Record<StageRow, { journal: RowCase[]; book: RowCase[] }> = {
  commissioning: {
    journal: [],
    book: [
      { status: 'DRAFT', workflowKey: 'book', cells: [
        ['AUTHOR', 'manuscript', 'edit', true], ['AUTHOR', 'metadata', 'edit', true],
        ['ACQUISITIONS_EDITOR', 'manuscript', 'edit'], ['SERIES_EDITOR', 'manuscript', 'comment'],
        ['AUTHOR', 'manuscript', 'read', false], ['COPY_EDITOR', 'manuscript', 'read'],
      ] },
      { status: 'CONTRACT', workflowKey: 'book', cells: [
        ['ACQUISITIONS_EDITOR', 'manuscript', 'edit'], ['AUTHOR', 'manuscript', 'read', true],
      ] },
    ],
  },
  submission: {
    journal: [
      { status: 'DRAFT', workflowKey: 'journal-article', cells: [
        ['AUTHOR', 'manuscript', 'edit', true], ['AUTHOR', 'metadata', 'edit', true], ['CO_AUTHOR', 'manuscript', 'edit', true],
      ] },
      { status: 'SUBMITTED', workflowKey: 'journal-article', cells: [
        ['AUTHOR', 'manuscript', 'read', true], ['SECTION_EDITOR', 'manuscript', 'comment'], ['MANAGING_EDITOR', 'manuscript', 'comment'],
        ['EDITOR_IN_CHIEF', 'manuscript', 'edit'],
      ] },
    ],
    book: [
      { status: 'DRAFT', workflowKey: 'chapter', cells: [
        ['CHAPTER_AUTHOR', 'manuscript', 'edit', true], ['VOLUME_EDITOR', 'manuscript', 'edit'],
      ] },
      { status: 'SUBMITTED', workflowKey: 'chapter', cells: [
        ['VOLUME_EDITOR', 'manuscript', 'comment'], ['CHAPTER_AUTHOR', 'manuscript', 'read', true],
      ] },
      { status: 'MANUSCRIPT_DELIVERY', workflowKey: 'book', cells: [
        ['AUTHOR', 'manuscript', 'edit', true], ['AUTHOR', 'metadata', 'edit', true],
      ] },
    ],
  },
  'peer-review': {
    journal: [
      { status: 'PEER_REVIEW', workflowKey: 'journal-article', cells: [
        ['PEER_REVIEWER', 'manuscript', 'comment'], ['SECTION_EDITOR', 'manuscript', 'comment'], ['GUEST_EDITOR', 'manuscript', 'comment'],
        ['AUTHOR', 'manuscript', 'read', true], ['COPY_EDITOR', 'manuscript', 'read'], ['TYPESETTER', 'master', 'read'],
      ] },
    ],
    book: [
      { status: 'PROPOSAL_REVIEW', workflowKey: 'book', cells: [
        ['PEER_REVIEWER', 'manuscript', 'comment'], ['SERIES_EDITOR', 'manuscript', 'comment'],
      ] },
      { status: 'PEER_REVIEW', workflowKey: 'chapter', cells: [
        ['PEER_REVIEWER', 'manuscript', 'comment'], ['SERIES_EDITOR', 'manuscript', 'comment'], ['VOLUME_EDITOR', 'manuscript', 'comment'],
        ['CHAPTER_AUTHOR', 'manuscript', 'read', true],
      ] },
    ],
  },
  revision: {
    journal: [
      { status: 'REVISION_REQUIRED', workflowKey: 'journal-article', cells: [
        ['AUTHOR', 'manuscript', 'edit', true], ['SECTION_EDITOR', 'manuscript', 'comment'], ['PEER_REVIEWER', 'manuscript', 'read'],
      ] },
    ],
    book: [
      { status: 'REVISION_REQUIRED', workflowKey: 'chapter', cells: [
        ['CHAPTER_AUTHOR', 'manuscript', 'edit', true], ['VOLUME_EDITOR', 'manuscript', 'edit'],
      ] },
    ],
  },
  copyediting: {
    journal: [
      { status: 'COPY_EDITING', workflowKey: 'journal-article', cells: [
        ['COPY_EDITOR', 'manuscript', 'suggest'], ['COPY_EDITOR', 'master', 'suggest'],
        ['AUTHOR', 'manuscript', 'comment', true], ['PRODUCTION_EDITOR', 'manuscript', 'suggest'], ['VENDOR_MANAGER', 'master', 'suggest'],
        ['TYPESETTER', 'manuscript', 'read'], ['PEER_REVIEWER', 'manuscript', 'read'], ['EDITOR_IN_CHIEF', 'manuscript', 'edit'],
        // Section editors manage production too: tracked changes here.
        ['SECTION_EDITOR', 'manuscript', 'suggest'], ['MANAGING_EDITOR', 'manuscript', 'read'],
      ] },
    ],
    book: [
      { status: 'COPY_EDITING', workflowKey: 'book', cells: [
        ['COPY_EDITOR', 'master', 'suggest'], ['PROJECT_EDITOR', 'master', 'suggest'], ['AUTHOR', 'master', 'comment', true],
        ['INDEXER', 'index', 'read'],
      ] },
    ],
  },
  artwork: {
    journal: [
      { status: 'ARTWORK_PROCESSING', workflowKey: 'journal-article', cells: [
        ['ARTWORK_EDITOR', 'artwork', 'edit'], ['AUTHOR', 'artwork', 'edit', true], ['ARTWORK_EDITOR', 'manuscript', 'read'],
        ['COPY_EDITOR', 'artwork', 'read'],
      ] },
    ],
    book: [
      { status: 'ARTWORK_PROCESSING', workflowKey: 'book', cells: [
        ['ARTWORK_EDITOR', 'artwork', 'edit'], ['RIGHTS_PERMISSIONS_MANAGER', 'artwork', 'comment'], ['COVER_DESIGNER', 'cover', 'edit'],
        ['COVER_DESIGNER', 'artwork', 'read'],
      ] },
    ],
  },
  typesetting: {
    journal: [
      { status: 'TYPESETTING', workflowKey: 'journal-article', cells: [
        ['TYPESETTER', 'master', 'edit'], ['TYPESETTER', 'manuscript', 'edit'], ['TYPESETTER', 'template', 'edit'],
        ['COPY_EDITOR', 'master', 'read'], ['AUTHOR', 'manuscript', 'read', true],
      ] },
    ],
    book: [
      { status: 'TYPESETTING', workflowKey: 'book', cells: [
        ['TYPESETTER', 'master', 'edit'], ['TYPESETTER', 'template', 'edit'], ['TYPESETTER', 'manuscript', 'read'],
        ['INDEXER', 'index', 'edit'], ['COVER_DESIGNER', 'cover', 'edit'],
      ] },
    ],
  },
  proofing: {
    journal: [
      { status: 'PROOF_REVIEW', workflowKey: 'journal-article', cells: [
        ['AUTHOR', 'proof', 'comment', true], ['PROOF_READER', 'proof', 'comment'], ['SECTION_EDITOR', 'proof', 'comment'],
        ['TYPESETTER', 'master', 'edit'], ['AUTHOR', 'manuscript', 'read', true],
        // A proof is never edited as a file, not even by the editor-in-chief.
        ['EDITOR_IN_CHIEF', 'proof', 'comment'],
      ] },
    ],
    book: [
      { status: 'FINAL_PROOFS', workflowKey: 'book', cells: [
        ['AUTHOR', 'proof', 'comment', true], ['PROOF_READER', 'proof', 'comment'], ['PROJECT_EDITOR', 'proof', 'comment'],
        ['INDEXER', 'index', 'edit'], ['INDEXER', 'proof', 'read'], ['TYPESETTER', 'master', 'edit'],
      ] },
      { status: 'INDEXING', workflowKey: 'book', cells: [['INDEXER', 'index', 'edit']] },
    ],
  },
  publishing: {
    journal: [
      { status: 'APPROVED', workflowKey: 'journal-article', cells: [
        ['PRODUCTION_EDITOR', 'metadata', 'edit'], ['PRODUCTION_EDITOR', 'master', 'edit'], ['AUTHOR', 'metadata', 'read', true],
      ] },
    ],
    book: [
      { status: 'APPROVED', workflowKey: 'book', cells: [
        ['PROJECT_EDITOR', 'metadata', 'edit'], ['TYPESETTER', 'epub', 'edit'], ['AUTHOR', 'metadata', 'read', true],
      ] },
    ],
  },
  print: {
    journal: [
      { status: 'APPROVED', workflowKey: 'journal-article', cells: [
        ['PRODUCTION_EDITOR', 'proof', 'comment'], ['PRODUCTION_EDITOR', 'metadata', 'edit'],
      ] },
    ],
    book: [
      { status: 'APPROVED', workflowKey: 'book', cells: [
        ['PROJECT_EDITOR', 'metadata', 'edit'], ['COVER_DESIGNER', 'cover', 'edit'],
      ] },
    ],
  },
  marketing: {
    journal: [
      { status: 'PUBLISHED', workflowKey: 'journal-article', cells: [['MARKETING_MANAGER', 'metadata', 'read']] },
    ],
    book: [
      { status: 'PUBLISHED', workflowKey: 'book', cells: [['MARKETING_MANAGER', 'metadata', 'suggest']] },
    ],
  },
  'post-publication': {
    journal: [
      { status: 'PUBLISHED', workflowKey: 'journal-article', cells: [
        ['RESEARCH_INTEGRITY_OFFICER', 'master', 'edit'], ['RESEARCH_INTEGRITY_OFFICER', 'manuscript', 'edit'],
        ['AUTHOR', 'manuscript', 'read', true], ['PRODUCTION_EDITOR', 'master', 'read'],
      ] },
    ],
    book: [
      { status: 'PUBLISHED', workflowKey: 'book', cells: [['PROJECT_EDITOR', 'master', 'edit'], ['AUTHOR', 'master', 'read', true]] },
    ],
  },
}

describe('the matrix, row by row (section W stage table)', () => {
  for (const row of STAGE_ROWS) {
    for (const flow of ['journal', 'book'] as const) {
      const cases = EXPECTED[row][flow]
      it(`${row} — ${flow}${cases.length ? '' : ' (no stage of this workflow)'}`, () => {
        for (const c of cases) {
          expect(rowsFor(c.status, c.workflowKey), `${c.workflowKey} ${c.status}`).toContain(row)
          for (const [role, file, level, own] of c.cells) {
            const got = fileAccess({ role, status: c.status, workflowKey: c.workflowKey, file, canSee: true, own: own ?? false })
            expect(got, `${c.workflowKey} ${c.status}: ${role} ${own ? '(own) ' : ''}${file}`).toBe(level)
          }
        }
        if (!cases.length) {
          const statuses = Object.values(WORKFLOWS).filter(w => w.key === 'journal-article').flatMap(w => w.stages.map(s => s.status))
          expect(statuses.some(st => rowsFor(st, 'journal-article').includes(row))).toBe(false)
        }
      })
    }
  }

  it('every stage of every workflow falls in a row, except rejected and withdrawn', () => {
    for (const w of Object.values(WORKFLOWS))
      for (const st of w.stages)
        if (!['REJECTED', 'WITHDRAWN'].includes(st.status)) expect(rowsFor(st.status, w.key).length, `${w.key} ${st.status}`).toBeGreaterThan(0)
  })

  it('someone who cannot see the work has no access to any file', () => {
    expect(fileAccess({ role: 'EDITOR_IN_CHIEF', status: 'COPY_EDITING', workflowKey: 'book', file: 'manuscript', canSee: false })).toBe('none')
  })

  it("the author's side never edits the manuscript in production (it proposes a version for approval instead)", () => {
    for (const status of ['ACCEPTED', 'COPY_EDITING', 'ARTWORK_PROCESSING', 'TYPESETTING', 'PROOF_REVIEW', 'APPROVED'])
      for (const role of ['AUTHOR', 'CO_AUTHOR'] as const)
        expect(fileAccess({ role, status, workflowKey: 'journal-article', file: 'manuscript', canSee: true, own: true })).not.toBe('edit')
  })

  it('each level opens the online editor in its mode', () => {
    expect(editorMode('edit')).toEqual({ mode: 'edit', edit: true, review: true, comment: true })
    expect(editorMode('suggest')).toEqual({ mode: 'edit', edit: false, review: true, comment: true })
    expect(editorMode('comment')).toEqual({ mode: 'edit', edit: false, review: false, comment: true })
    expect(editorMode('read')).toEqual({ mode: 'view', edit: false, review: false, comment: false })
  })
})

// ── Through the API ─────────────────────────────────────

const teardownSharedConnections = registerTestFileForCleanup()
const tag = `perm-${randomUUID().slice(0, 8)}`
let tenantId: string, journal: string, series: string
const u: Record<string, TestUser> = {}
const call = (k: string) => makeCaller(u[k]!)

async function mkUser(role: string, label: string) {
  const row = await prisma.user.create({ data: { tenantId, keycloakId: `kc-${tag}-${label}`, email: `${label}-${tag}@test.local`, role: role as never, status: 'ACTIVE' } })
  u[label] = { id: row.id, tenantId, role: role as never, email: row.email }
  return row
}
async function work(publicationId: string, workflowKey: string, status: string) {
  const sub = await prisma.submission.create({
    data: { tenantId, publicationId, authorId: u['author']!.id, workflowKey, status: status as never, title: `W ${status} ${tag} title`, keywords: ['k'] },
  })
  await prisma.manuscript.create({ data: { submissionId: sub.id, format: 'DOCX', minioPath: 's3://x', minioKey: `${tag}/${sub.id}.docx`, fileSizeBytes: 10 } })
  return sub.id
}
const editorFor = async (who: string, id: string) => (await call(who).submission.getManuscriptEditorUrl({ submissionId: id }))

beforeAll(async () => {
  tenantId = (await prisma.tenant.create({ data: { name: `T ${tag}`, slug: `t-${tag}` } })).id
  journal = (await prisma.publication.create({ data: { tenantId, title: `J ${tag}` } })).id
  series = (await prisma.publication.create({ data: { tenantId, title: `S ${tag}`, type: 'BOOK_SERIES' } })).id
  for (const [role, label] of [['AUTHOR', 'author'], ['COPY_EDITOR', 'copy'], ['SECTION_EDITOR', 'section'], ['PEER_REVIEWER', 'reviewer'],
    ['TYPESETTER', 'typesetter'], ['COVER_DESIGNER', 'cover']] as const) await mkUser(role, label)
})
afterAll(async () => {
  await prisma.submission.deleteMany({ where: { tenantId } })
  await prisma.tenant.deleteMany({ where: { id: tenantId } })
  await teardownSharedConnections()
})

describe('the online editor opens in the level the matrix gives', () => {
  it('copyediting: the copy editor with tracked changes only, the author with comments only', async () => {
    const id = await work(journal, 'journal-article', 'COPY_EDITING')
    // DEF-23: the copy editor sees the paper once it is given to them.
    await prisma.copyEdit.create({ data: { submissionId: id, editorId: u['copy']!.id } })
    const ce = await editorFor('copy', id)
    expect(ce.access).toBe('suggest')
    expect(ce.config.document.permissions).toMatchObject({ edit: false, review: true, comment: true })
    expect(ce.config.editorConfig.mode).toBe('edit')
    const au = await editorFor('author', id)
    expect(au.access).toBe('comment')
    expect(au.config.document.permissions).toMatchObject({ edit: false, review: false, comment: true })
  })

  it('revision: the author edits; peer review: the handling editor comments', async () => {
    expect((await editorFor('author', await work(journal, 'journal-article', 'REVISION_REQUIRED'))).access).toBe('edit')
    expect((await editorFor('section', await work(journal, 'journal-article', 'PEER_REVIEW'))).access).toBe('comment')
  })

  it('a reviewer only reads in the file: their comments belong in the review workspace', async () => {
    const id = await work(journal, 'journal-article', 'PEER_REVIEW')
    await prisma.review.create({ data: { submissionId: id, reviewerId: u['reviewer']!.id, status: 'IN_PROGRESS' } })
    const r = await editorFor('reviewer', id)
    expect(r.access).toBe('read')
    expect(r.config.editorConfig.mode).toBe('view')
    expect((await call('reviewer').permissions.forSubmission({ submissionId: id })).files.manuscript).toBe('read')
  })

  it('typesetting: the typesetter edits a journal article, not once proofs are out', async () => {
    expect((await editorFor('typesetter', await work(journal, 'journal-article', 'TYPESETTING'))).access).toBe('edit')
    expect((await editorFor('typesetter', await work(journal, 'journal-article', 'PROOF_REVIEW'))).access).toBe('read')
  })
})

describe('permissions.forSubmission', () => {
  it('a cover designer edits the cover of their book and cannot open its text', async () => {
    const id = await work(series, 'book', 'ARTWORK_PROCESSING')
    await prisma.roleAssignment.create({ data: { tenantId, userId: u['cover']!.id, submissionId: id } })
    const res = await call('cover').permissions.forSubmission({ submissionId: id })
    expect(res).toMatchObject({ flow: 'book', rows: ['artwork'] })
    expect(res.files).toMatchObject({ cover: 'edit', metadata: 'read', manuscript: 'none', master: 'none', artwork: 'none' })
  })

  it('a reviewer not assigned to the paper has access to nothing', async () => {
    const id = await work(journal, 'journal-article', 'PEER_REVIEW')
    const res = await call('reviewer').permissions.forSubmission({ submissionId: id })
    expect(Object.values(res.files).every(a => a === 'none')).toBe(true)
  })

  it('the author: their draft to edit, its details too', async () => {
    const id = await work(journal, 'journal-article', 'DRAFT')
    expect((await call('author').permissions.forSubmission({ submissionId: id })).files).toMatchObject({ manuscript: 'edit', metadata: 'edit', proof: 'read' })
  })
})
