// X4: each kind of work follows its own workflow definition. The journal
// flow is unchanged (pinned to the table PubFlow always had); a book and a
// chapter of an edited volume run from their own definitions.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import {
  WORKFLOWS, VALID_TRANSITIONS, PRODUCTION_STATUSES, BUILTIN_TOOL_KEYS, SubmissionStatusSchema,
  definitionProblems, decisionOnlyStatuses, stageOf, workflowFor, transitionTable,
} from '@pubflow/types'
import { prisma } from '../src/lib/prisma.js'
import { makeCaller, registerTestFileForCleanup } from './caller.js'
import { createProofFixture, type ApiFixture } from './fixtures.js'

// The journal table as it was before X4, frozen.
const JOURNAL_BEFORE_X4: Record<string, string[]> = {
  DRAFT:              ['SUBMITTED', 'WITHDRAWN'],
  SUBMITTED:          ['DRAFT', 'DESK_REVIEW', 'REJECTED', 'WITHDRAWN'],
  DESK_REVIEW:        ['PEER_REVIEW', 'REVISION_REQUIRED', 'REJECTED', 'WITHDRAWN'],
  PEER_REVIEW:        ['REVISION_REQUIRED', 'ACCEPTED', 'REJECTED', 'WITHDRAWN'],
  REVISION_REQUIRED:  ['REVISED', 'WITHDRAWN'],
  REVISED:            ['PEER_REVIEW', 'ACCEPTED', 'REJECTED', 'WITHDRAWN'],
  ACCEPTED:           ['COPY_EDITING'],
  COPY_EDITING:       ['ARTWORK_PROCESSING'],
  ARTWORK_PROCESSING: ['TYPESETTING'],
  TYPESETTING:        ['PROOF_REVIEW'],
  PROOF_REVIEW:       ['APPROVED', 'TYPESETTING'],
  APPROVED:           ['PUBLISHED'],
  PUBLISHED: [], REJECTED: [], WITHDRAWN: [],
}

const sorted = (t: Record<string, readonly string[] | undefined>) =>
  Object.fromEntries(Object.entries(t).map(([k, v]) => [k, [...(v ?? [])].sort()]))

describe('the definitions', () => {
  it('the journal flow is exactly the table PubFlow had before', () => {
    const journal = workflowFor('journal-article')
    expect(sorted(transitionTable(journal))).toEqual(sorted(JOURNAL_BEFORE_X4))
    for (const s of SubmissionStatusSchema.options) {
      expect([...VALID_TRANSITIONS[s]].sort(), s).toEqual([...(JOURNAL_BEFORE_X4[s] ?? [])].sort())
    }
    expect(sorted(transitionTable(WORKFLOWS['special-issue-article']))).toEqual(sorted(JOURNAL_BEFORE_X4))
    // Unknown or missing keys follow the journal flow.
    expect(workflowFor(null).key).toBe('journal-article')
    expect(workflowFor('nonsense').key).toBe('journal-article')
  })

  it('keeps the journal’s decision-only, editorial and production stages', () => {
    const journal = workflowFor('journal-article')
    expect(decisionOnlyStatuses(journal).sort()).toEqual(['ACCEPTED', 'REJECTED', 'REVISION_REQUIRED'])
    const phase = (p: string) => journal.stages.filter(s => s.phase === p).map(s => s.status).sort()
    expect(phase('editorial')).toEqual(['DESK_REVIEW', 'PEER_REVIEW', 'REVISED', 'SUBMITTED'])
    expect(phase('production')).toEqual(['ACCEPTED', 'APPROVED', 'ARTWORK_PROCESSING', 'COPY_EDITING', 'PROOF_REVIEW', 'TYPESETTING'])
  })

  it('runs the same bots at each journal stage as before', () => {
    const journal = workflowFor('journal-article')
    const bots = (s: string) => [...(stageOf(journal, s)?.bots ?? [])].sort()
    expect(bots('SUBMITTED')).toEqual(['completeness', 'data-availability', 'ethics', 'intake-classify', 'integrity', 'license', 'permissions', 'references', 'screening', 'similarity'])
    expect(bots('REVISED')).toEqual(['integrity', 'permissions', 'rebuttal', 'references', 'revision-diff'])
    expect(bots('COPY_EDITING')).toEqual(['author-queries', 'reference-style', 'style-manual'])
    expect(bots('ARTWORK_PROCESSING')).toEqual(['alt-text', 'artwork-qa'])
    expect(bots('ACCEPTED')).toEqual(['apc-invoice'])
    expect(bots('PUBLISHED')).toEqual(['archival', 'promo-kit'])
  })

  it('every definition is sound', () => {
    for (const def of Object.values(WORKFLOWS)) {
      expect(definitionProblems(def, SubmissionStatusSchema.options, BUILTIN_TOOL_KEYS), def.key).toEqual([])
    }
  })

  it('every production-phase stage counts as production for production staff', () => {
    for (const def of Object.values(WORKFLOWS)) {
      for (const s of def.stages.filter(s => s.phase === 'production')) {
        expect(PRODUCTION_STATUSES as readonly string[], `${def.key} ${s.status}`).toContain(s.status)
      }
    }
  })

  it('a book goes proposal → contract → … → index → final proofs; a chapter waits for its volume', () => {
    expect(transitionTable(WORKFLOWS.book).PROOF_REVIEW?.sort()).toEqual(['INDEXING', 'TYPESETTING'])
    expect(WORKFLOWS.book.decisions.ACCEPT).toBe('CONTRACT')
    expect(transitionTable(WORKFLOWS.textbook).MANUSCRIPT_DELIVERY).toEqual(['DEVELOPMENTAL_EDIT'])
    expect(WORKFLOWS.chapter.proofOutcomes?.approved).toBe('READY_FOR_ASSEMBLY')
    expect(WORKFLOWS['edited-volume'].childWorkflow).toBe('chapter')
  })

  it('reports a broken definition', () => {
    const broken = { ...WORKFLOWS.book, transitions: WORKFLOWS.book.transitions.filter(t => t.from !== 'INDEXING') }
    expect(definitionProblems(broken, SubmissionStatusSchema.options, BUILTIN_TOOL_KEYS).join('; '))
      .toMatch(/INDEXING is a dead end.*FINAL_PROOFS cannot be reached/)
  })
})

// ── Running books and chapters through the API ───────────

let fx: ApiFixture
let eic: { id: string; email: string }
let bookListId: string
const teardownSharedConnections = registerTestFileForCleanup()
const as = (id: string, role: string) => makeCaller({ id, role, tenantId: fx.tenantId } as never)
const author = () => as(fx.authorId, 'AUTHOR')
const chief = () => as(eic.id, 'EDITOR_IN_CHIEF')
const section = () => as(fx.editorId, 'SECTION_EDITOR')

const giveManuscript = (submissionId: string) => prisma.manuscript.create({
  data: { submissionId, format: 'DOCX', minioKey: `test-x4/${submissionId}/m.docx`, minioPath: 's3://x', fileSizeBytes: 10, version: 1, isLatest: true },
})
const statusOf = async (id: string) => (await prisma.submission.findUniqueOrThrow({ where: { id } })).status
const draft = (title: string, extra: Record<string, unknown> = {}) => author().submission.create({
  publicationId: bookListId, title, abstract: 'A'.repeat(60), keywords: ['books'], coAuthors: [], ...extra,
})

/** Typeset and send to proofreading, then let the proofreader approve. */
async function approveProof(submissionId: string) {
  await prisma.submission.update({ where: { id: submissionId }, data: { status: 'PROOF_REVIEW' } })
  const output = await prisma.output.create({
    data: { submissionId, format: 'PDF_PRINT', engine: 'LATEX', minioKey: `outputs/${submissionId}/p.pdf`, status: 'COMPLETED', generatedAt: new Date() },
  })
  const review = await prisma.proofReview.create({ data: { submissionId, reviewerId: fx.proofReaderId!, outputId: output.id } })
  await as(fx.proofReaderId!, 'PROOF_READER').proofReview.submit({ id: review.id, status: 'APPROVED' })
}

beforeAll(async () => {
  fx = await createProofFixture('x4')
  eic = await prisma.user.create({ data: { tenantId: fx.tenantId, role: 'EDITOR_IN_CHIEF', keycloakId: `kc-x4-eic-${fx.tenantId}`, email: `eic-x4-${fx.tenantId.slice(0, 8)}@test.local` } })
  bookListId = (await prisma.publication.create({ data: { tenantId: fx.tenantId, title: 'X4 Monographs', type: 'BOOK' } })).id
})
afterAll(async () => { await fx.cleanup(); await teardownSharedConnections() })

describe('choosing a workflow', () => {
  it('journals follow the journal flow; book lists default to a book', async () => {
    const article = await author().submission.create({ publicationId: fx.publicationId, title: 'An ordinary journal article', keywords: ['xx'], coAuthors: [] })
    expect(article.workflowKey).toBe('journal-article')
    await expect(author().submission.create({ publicationId: fx.publicationId, title: 'A book in a journal', keywords: ['xx'], coAuthors: [], workflowKey: 'book' }))
      .rejects.toThrow(/journal can't start a book/)
    expect((await draft('A plain monograph draft')).workflowKey).toBe('book')
    expect((await draft('A textbook draft please', { workflowKey: 'textbook' })).workflowKey).toBe('textbook')
    await expect(draft('A chapter with no volume', { workflowKey: 'chapter' })).rejects.toThrow(/can't start a chapter/)
  })
})

describe('a book', () => {
  it('runs from proposal to publication', async () => {
    const book = await draft('A monograph on workflow engines')
    await expect(author().submission.submit({ id: book.id })).rejects.toThrow(/Upload a manuscript file first/)
    await giveManuscript(book.id)
    // A proposal needs no licence yet: that comes with the contract.
    await author().submission.submit({ id: book.id })
    expect(await statusOf(book.id)).toBe('PROPOSAL_REVIEW')

    await expect(section().submission.advanceStatus({ submissionId: book.id, toStatus: 'CONTRACT' }))
      .rejects.toThrow(/Record an editorial decision instead/)
    await chief().submission.makeDecision({ submissionId: book.id, decision: 'ACCEPT' })
    expect(await statusOf(book.id)).toBe('CONTRACT')

    await section().submission.advanceStatus({ submissionId: book.id, toStatus: 'MANUSCRIPT_DELIVERY' })
    await expect(section().submission.advanceStatus({ submissionId: book.id, toStatus: 'COPY_EDITING' }))
      .rejects.toThrow(/Assign a copy editor first/)
    await section().copyEdit.assign({ submissionId: book.id, editorId: fx.copyEditorId! })
    expect(await statusOf(book.id)).toBe('COPY_EDITING')

    // First proofs approved → the index, not publication.
    await approveProof(book.id)
    expect(await statusOf(book.id)).toBe('INDEXING')
    await section().submission.advanceStatus({ submissionId: book.id, toStatus: 'FINAL_PROOFS' })
    await section().submission.advanceStatus({ submissionId: book.id, toStatus: 'APPROVED' })

    await expect(section().submission.advanceStatus({ submissionId: book.id, toStatus: 'PUBLISHED' }))
      .rejects.toThrow(/Only the editor-in-chief/)
    await chief().submission.advanceStatus({ submissionId: book.id, toStatus: 'PUBLISHED' })
    const done = await prisma.submission.findUniqueOrThrow({ where: { id: book.id } })
    expect(done.status).toBe('PUBLISHED')
    expect(done.publishedAt).not.toBeNull()
  })

  it('is never put into a journal issue', async () => {
    const book = await draft('A monograph not for issues')
    await prisma.submission.update({ where: { id: book.id }, data: { status: 'APPROVED' } })
    const issue = await prisma.issue.create({ data: { publicationId: bookListId, volume: 1, number: 1, year: 2026 } })
    await expect(chief().issue.assignSubmission({ issueId: issue.id, submissionId: book.id }))
      .rejects.toThrow(/not published in issues/)
  })
})

describe('an edited volume and its chapters', () => {
  it('collects chapters, assembles when they are ready, and publishes them together', async () => {
    const volume = await draft('An edited volume on publishing', { workflowKey: 'edited-volume' })
    await giveManuscript(volume.id)
    await author().submission.submit({ id: volume.id })
    await chief().submission.makeDecision({ submissionId: volume.id, decision: 'ACCEPT' })
    await expect(draft('Too early for a chapter', { parentId: volume.id })).rejects.toThrow(/not taking chapters/)
    await section().submission.advanceStatus({ submissionId: volume.id, toStatus: 'CHAPTERS_IN_PROGRESS' })
    await expect(section().submission.advanceStatus({ submissionId: volume.id, toStatus: 'ASSEMBLY' }))
      .rejects.toThrow(/no chapters yet/)

    expect(await author().submission.openVolumes({ publicationId: bookListId })).toEqual([{ id: volume.id, title: volume.title }])
    const chapter = await draft('Chapter one of the volume', { parentId: volume.id })
    expect(chapter).toMatchObject({ workflowKey: 'chapter', parentId: volume.id })
    await giveManuscript(chapter.id)
    await author().submission.submit({ id: chapter.id })
    expect(await statusOf(chapter.id)).toBe('SUBMITTED')
    await section().submission.advanceStatus({ submissionId: chapter.id, toStatus: 'PEER_REVIEW' })
    await chief().submission.makeDecision({ submissionId: chapter.id, decision: 'ACCEPT' })
    expect(await statusOf(chapter.id)).toBe('ACCEPTED')

    await expect(section().submission.advanceStatus({ submissionId: volume.id, toStatus: 'ASSEMBLY' }))
      .rejects.toThrow(/1 chapter is not ready for assembly: Chapter one of the volume \(accepted\)/)

    // Proofs approved → ready to join the volume, not published alone.
    await approveProof(chapter.id)
    expect(await statusOf(chapter.id)).toBe('READY_FOR_ASSEMBLY')
    await expect(chief().submission.advanceStatus({ submissionId: chapter.id, toStatus: 'PUBLISHED' }))
      .rejects.toThrow(/published together with its volume/)

    await section().submission.advanceStatus({ submissionId: volume.id, toStatus: 'ASSEMBLY' })
    await section().submission.advanceStatus({ submissionId: volume.id, toStatus: 'INDEXING' })
    await section().submission.advanceStatus({ submissionId: volume.id, toStatus: 'FINAL_PROOFS' })
    await section().submission.advanceStatus({ submissionId: volume.id, toStatus: 'APPROVED' })
    await chief().submission.advanceStatus({ submissionId: volume.id, toStatus: 'PUBLISHED' })
    expect(await statusOf(volume.id)).toBe('PUBLISHED')
    expect(await statusOf(chapter.id)).toBe('PUBLISHED')
    const log = await prisma.workflowLog.findFirst({ where: { submissionId: chapter.id, toStatus: 'PUBLISHED' } })
    expect(log?.note).toBe('Published with its volume')
  })
})
