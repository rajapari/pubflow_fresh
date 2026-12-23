// X4: each kind of work follows its own workflow definition. The journal
// flow is unchanged (pinned to the table PubFlow always had); a book and a
// chapter of an edited volume run from their own definitions.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import {
  WORKFLOWS, VALID_TRANSITIONS, PRODUCTION_STATUSES, BUILTIN_TOOL_KEYS, SubmissionStatusSchema,
  definitionProblems, decisionOnlyStatuses, stageOf, workflowFor, transitionTable, startableWorkflows, starterDocument,
} from '@pubflow/types'
import { prisma } from '../src/lib/prisma.js'
import { makeCaller, getMinio, registerTestFileForCleanup } from './caller.js'
import { authorMayWrite } from '../src/lib/submission-access.js'
import { createProofFixture, type ApiFixture } from './fixtures.js'

// The journal table as it was before X4, frozen.
const JOURNAL_BEFORE_X4: Record<string, string[]> = {
  DRAFT:              ['SUBMITTED', 'WITHDRAWN'],
  SUBMITTED:          ['DRAFT', 'DESK_REVIEW', 'REJECTED', 'WITHDRAWN'],
  // UI test round 12 (2026-12-24): no revision before review; back to the author as a draft instead.
  DESK_REVIEW:        ['PEER_REVIEW', 'DRAFT', 'REJECTED', 'WITHDRAWN'],
  PEER_REVIEW:        ['REVISION_REQUIRED', 'ACCEPTED', 'REJECTED', 'WITHDRAWN'],
  REVISION_REQUIRED:  ['REVISED', 'WITHDRAWN'],
  // UI test OBS-32 (2026-12-23): a revised paper can be sent back for another round.
  REVISED:            ['PEER_REVIEW', 'REVISION_REQUIRED', 'ACCEPTED', 'REJECTED', 'WITHDRAWN'],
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
    // OBS-31: screening, similarity and ethics run again on a revision.
    expect(bots('REVISED')).toEqual(['ethics', 'integrity', 'permissions', 'rebuttal', 'references', 'revision-diff', 'screening', 'similarity'])
    expect(bots('COPY_EDITING')).toEqual(['author-queries', 'reference-style', 'style-manual'])
    expect(bots('ARTWORK_PROCESSING')).toEqual(['alt-text', 'artwork-qa'])
    expect(bots('ACCEPTED')).toEqual(['apc-invoice'])
    // X1: the content master, built on arrival at typesetting.
    expect(bots('TYPESETTING')).toEqual(['content-master'])
    expect(bots('PUBLISHED')).toEqual(['archival', 'promo-kit'])
  })

  it('the journal author still writes only in the draft and the revision', () => {
    const journal = workflowFor('journal-article')
    expect(journal.stages.filter(s => s.authorWrites).map(s => s.status)).toEqual(['DRAFT', 'REVISION_REQUIRED', 'REVISED'])
    expect(journal.stages.filter(s => s.startsManuscript).map(s => s.status)).toEqual(['DRAFT'])
    expect(starterDocument(journal, 'DRAFT')).toBe('blank')
  })

  it('book authors write through manuscript delivery and the editing rounds, not under review', () => {
    const at = (key: string, status: string) => authorMayWrite({ workflowKey: key, status })
    expect(at('book', 'MANUSCRIPT_DELIVERY')).toBe(true)
    expect(at('textbook', 'DEVELOPMENTAL_EDIT')).toBe(true)
    expect(at('trade-fiction', 'LINE_EDIT')).toBe(true)
    expect(at('trade-nonfiction', 'FACT_CHECK')).toBe(true)
    expect(at('trade-nonfiction', 'LEGAL_READ')).toBe(false)
    expect(at('book', 'PROPOSAL_REVIEW')).toBe(false)
    expect(at('book', 'COPY_EDITING')).toBe(false)
    expect(at('edited-volume', 'CHAPTERS_IN_PROGRESS')).toBe(true)
    expect(at('chapter', 'DRAFT')).toBe(true)
    // What the online editor starts from.
    expect(starterDocument(WORKFLOWS.book, 'DRAFT')).toBe('proposal')
    expect(starterDocument(WORKFLOWS['trade-fiction'], 'DRAFT')).toBe('fiction-proposal')
    expect(starterDocument(WORKFLOWS['multi-volume-set'], 'DRAFT')).toBe('volume-proposal')
    expect(starterDocument(WORKFLOWS.book, 'MANUSCRIPT_DELIVERY')).toBe('book')
    expect(starterDocument(WORKFLOWS['edited-volume'], 'CHAPTERS_IN_PROGRESS')).toBe('front-matter')
    expect(starterDocument(WORKFLOWS.chapter, 'DRAFT')).toBe('chapter')
    expect(starterDocument(WORKFLOWS['reference-entry'], 'DRAFT')).toBe('entry')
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
    expect(WORKFLOWS['edited-volume'].children?.workflows).toEqual(['chapter'])
  })

  it('trade books are edited in rounds; fiction has no index, non-fiction is fact-checked', () => {
    const fiction = transitionTable(WORKFLOWS['trade-fiction'])
    expect(fiction.STRUCTURAL_EDIT?.sort()).toEqual(['LINE_EDIT', 'MANUSCRIPT_DELIVERY'])
    expect(fiction.LINE_EDIT?.sort()).toEqual(['COPY_EDITING', 'SENSITIVITY_READ'])
    expect(fiction.PROOF_REVIEW?.sort()).toEqual(['FINAL_PROOFS', 'TYPESETTING'])
    expect(stageOf(WORKFLOWS['trade-fiction'], 'INDEXING')).toBeUndefined()
    const nonfiction = transitionTable(WORKFLOWS['trade-nonfiction'])
    expect(nonfiction.LINE_EDIT).toEqual(['FACT_CHECK'])
    expect(nonfiction.FACT_CHECK?.sort()).toEqual(['COPY_EDITING', 'LEGAL_READ'])
    expect(nonfiction.PROOF_REVIEW?.sort()).toEqual(['INDEXING', 'TYPESETTING'])
  })

  it('reference works hold entries, sets hold volumes, and parts are never started on their own', () => {
    expect(WORKFLOWS['reference-work'].children).toMatchObject({ workflows: ['reference-entry'], waitAt: 'ENTRIES_IN_PROGRESS' })
    expect(WORKFLOWS['multi-volume-set'].children).toMatchObject({
      workflows: ['book', 'edited-volume', 'textbook', 'reference-work'], readyAt: ['APPROVED', 'PUBLISHED'],
    })
    const startable = startableWorkflows('BOOK').map(w => w.key)
    expect(startable).toEqual(expect.arrayContaining(['book', 'textbook', 'trade-fiction', 'trade-nonfiction', 'edited-volume', 'reference-work', 'multi-volume-set']))
    expect(startable).not.toContain('chapter')
    expect(startable).not.toContain('reference-entry')
    expect(startableWorkflows('JOURNAL').map(w => w.key)).toEqual(['journal-article'])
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

    expect(await author().submission.openParents({ publicationId: bookListId })).toContainEqual({
      id: volume.id, title: volume.title, kind: 'Edited volume', noun: 'chapter', partWorkflows: [{ key: 'chapter', name: 'Chapter (edited volume)' }],
    })
    const chapter = await draft('Chapter one of the volume', { parentId: volume.id })
    expect(chapter).toMatchObject({ workflowKey: 'chapter', parentId: volume.id })
    await giveManuscript(chapter.id)
    await author().submission.submit({ id: chapter.id })
    expect(await statusOf(chapter.id)).toBe('SUBMITTED')
    await section().submission.advanceStatus({ submissionId: chapter.id, toStatus: 'PEER_REVIEW' })
    await chief().submission.makeDecision({ submissionId: chapter.id, decision: 'ACCEPT' })
    expect(await statusOf(chapter.id)).toBe('ACCEPTED')

    await expect(section().submission.advanceStatus({ submissionId: volume.id, toStatus: 'ASSEMBLY' }))
      .rejects.toThrow(/1 chapter is not ready: Chapter one of the volume \(accepted\)/)

    // Proofs approved → ready to join the volume, not published alone.
    await approveProof(chapter.id)
    expect(await statusOf(chapter.id)).toBe('READY_FOR_ASSEMBLY')
    await expect(chief().submission.advanceStatus({ submissionId: chapter.id, toStatus: 'PUBLISHED' }))
      .rejects.toThrow(/published together with the book it is part of/)

    await section().submission.advanceStatus({ submissionId: volume.id, toStatus: 'ASSEMBLY' })
    await section().submission.advanceStatus({ submissionId: volume.id, toStatus: 'INDEXING' })
    await section().submission.advanceStatus({ submissionId: volume.id, toStatus: 'FINAL_PROOFS' })
    await section().submission.advanceStatus({ submissionId: volume.id, toStatus: 'APPROVED' })
    await chief().submission.advanceStatus({ submissionId: volume.id, toStatus: 'PUBLISHED' })
    expect(await statusOf(volume.id)).toBe('PUBLISHED')
    expect(await statusOf(chapter.id)).toBe('PUBLISHED')
    const log = await prisma.workflowLog.findFirst({ where: { submissionId: chapter.id, toStatus: 'PUBLISHED' } })
    expect(log?.note).toBe('Published with the book it is part of')
  })
})

/** Submit a proposal and accept it: the book is under contract. */
async function underContract(id: string) {
  await giveManuscript(id)
  await author().submission.submit({ id })
  await chief().submission.makeDecision({ submissionId: id, decision: 'ACCEPT' })
  expect(await statusOf(id)).toBe('CONTRACT')
}
const advance = (id: string, toStatus: string) =>
  section().submission.advanceStatus({ submissionId: id, toStatus: toStatus as never })

describe('trade books', () => {
  it('fiction: structural and line edits, an optional sensitivity read, no index', async () => {
    const novel = await draft('A novel about a lighthouse', { workflowKey: 'trade-fiction' })
    await underContract(novel.id)
    await advance(novel.id, 'MANUSCRIPT_DELIVERY')
    await advance(novel.id, 'STRUCTURAL_EDIT')
    // Back to the author for a rewrite, then on again.
    await advance(novel.id, 'MANUSCRIPT_DELIVERY')
    await advance(novel.id, 'STRUCTURAL_EDIT')
    await advance(novel.id, 'LINE_EDIT')
    await advance(novel.id, 'SENSITIVITY_READ')
    await section().copyEdit.assign({ submissionId: novel.id, editorId: fx.copyEditorId! })
    expect(await statusOf(novel.id)).toBe('COPY_EDITING')
    await approveProof(novel.id)
    expect(await statusOf(novel.id)).toBe('FINAL_PROOFS')
    await expect(advance(novel.id, 'INDEXING')).rejects.toThrow(/Cannot transition from FINAL_PROOFS to INDEXING/)
    await advance(novel.id, 'APPROVED')
    await chief().submission.advanceStatus({ submissionId: novel.id, toStatus: 'PUBLISHED' })
    expect(await statusOf(novel.id)).toBe('PUBLISHED')
  })

  it('non-fiction: a fact-check, then copyediting with or without a legal read', async () => {
    const memoir = await draft('A history of the printing press', { workflowKey: 'trade-nonfiction' })
    await underContract(memoir.id)
    for (const st of ['MANUSCRIPT_DELIVERY', 'STRUCTURAL_EDIT', 'LINE_EDIT', 'FACT_CHECK']) await advance(memoir.id, st)
    await expect(advance(memoir.id, 'COPY_EDITING')).rejects.toThrow(/Assign a copy editor first/)
    await advance(memoir.id, 'LEGAL_READ')
    await section().copyEdit.assign({ submissionId: memoir.id, editorId: fx.copyEditorId! })
    await approveProof(memoir.id)
    expect(await statusOf(memoir.id)).toBe('INDEXING')
  })
})

describe('a reference work and its entries', () => {
  it('collects entries and publishes them with the work', async () => {
    const handbook = await draft('A handbook of scholarly publishing', { workflowKey: 'reference-work' })
    await underContract(handbook.id)
    await advance(handbook.id, 'ENTRIES_IN_PROGRESS')
    const entry = await draft('Entry on peer review', { parentId: handbook.id })
    expect(entry.workflowKey).toBe('reference-entry')
    await expect(draft('Entry as a chapter', { parentId: handbook.id, workflowKey: 'chapter' })).rejects.toThrow(/entry here follows one of: Reference entry/)
    await giveManuscript(entry.id)
    await author().submission.submit({ id: entry.id })
    // The section editor may accept an entry without outside review.
    await chief().submission.makeDecision({ submissionId: entry.id, decision: 'ACCEPT' })
    await expect(advance(handbook.id, 'ASSEMBLY')).rejects.toThrow(/1 entry is not ready/)
    await approveProof(entry.id)
    for (const st of ['ASSEMBLY', 'INDEXING', 'FINAL_PROOFS', 'APPROVED']) await advance(handbook.id, st)
    await chief().submission.advanceStatus({ submissionId: handbook.id, toStatus: 'PUBLISHED' })
    expect(await statusOf(entry.id)).toBe('PUBLISHED')
  })
})

describe('a multi-volume set', () => {
  it('runs each volume as its own book and publishes the waiting ones with the set', async () => {
    const set = await draft('A history of the book in three volumes', { workflowKey: 'multi-volume-set' })
    await underContract(set.id)
    await advance(set.id, 'VOLUMES_IN_PROGRESS')

    // Volume 1: a monograph, published as soon as it is ready.
    const v1 = await draft('Volume one: manuscripts', { parentId: set.id })
    expect(v1).toMatchObject({ workflowKey: 'book', parentId: set.id })
    // Volume 2: an edited volume with its own chapters.
    const v2 = await draft('Volume two: print', { parentId: set.id, workflowKey: 'edited-volume' })
    await expect(draft('Volume three as fiction', { parentId: set.id, workflowKey: 'trade-fiction' })).rejects.toThrow(/volume here follows one of/)

    await underContract(v1.id)
    await prisma.submission.update({ where: { id: v1.id }, data: { status: 'APPROVED' } })
    await chief().submission.advanceStatus({ submissionId: v1.id, toStatus: 'PUBLISHED' })

    await underContract(v2.id)
    await advance(v2.id, 'CHAPTERS_IN_PROGRESS')
    const ch = await draft('A chapter in volume two', { parentId: v2.id })
    await prisma.submission.update({ where: { id: ch.id }, data: { status: 'READY_FOR_ASSEMBLY' } })
    await expect(advance(set.id, 'INDEXING')).rejects.toThrow(/1 volume is not ready: Volume two: print \(chapters in progress\)/)
    for (const st of ['ASSEMBLY', 'INDEXING', 'FINAL_PROOFS', 'APPROVED']) await advance(v2.id, st)

    // The cumulative index waits for every volume; then the set is published,
    // taking volume two and its chapter with it.
    for (const st of ['INDEXING', 'FINAL_PROOFS', 'APPROVED']) await advance(set.id, st)
    await chief().submission.advanceStatus({ submissionId: set.id, toStatus: 'PUBLISHED' })
    expect(await statusOf(set.id)).toBe('PUBLISHED')
    expect(await statusOf(v2.id)).toBe('PUBLISHED')
    expect(await statusOf(ch.id)).toBe('PUBLISHED')
    // Volume one kept its own publication date.
    expect(await prisma.workflowLog.count({ where: { submissionId: v1.id, toStatus: 'PUBLISHED' } })).toBe(1)
  })
})

describe('writing in the online editor', () => {
  const docText = async (submissionId: string) => {
    const ms = await prisma.manuscript.findFirstOrThrow({ where: { submissionId, isLatest: true } })
    // Stored uncompressed, so the XML reads straight out of the file.
    return (await getMinio().download(ms.minioKey)).toString('utf8')
  }

  it('a chapter author starts from the chapter headings', async () => {
    const volume = await draft('A volume for editor tests', { workflowKey: 'edited-volume' })
    await underContract(volume.id)
    await advance(volume.id, 'CHAPTERS_IN_PROGRESS')
    const chapter = await draft('A chapter written online', { parentId: volume.id })
    await author().submission.createBlankManuscript({ submissionId: chapter.id })
    const xml = await docText(chapter.id)
    expect(xml).toContain('A chapter written online')
    expect(xml).toContain('<w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t xml:space="preserve">Abstract</w:t>')
    expect(xml).toContain('word/styles.xml')
    // The volume editor writes the introduction and front matter.
    await author().submission.createBlankManuscript({ submissionId: volume.id })
    expect(await docText(volume.id)).toContain('List of contributors')
  })

  it('a book author starts the full manuscript after the contract, once per stage', async () => {
    const book = await draft('A monograph written online')
    await author().submission.createBlankManuscript({ submissionId: book.id })
    expect(await docText(book.id)).toContain('Readership and market')
    await author().submission.submit({ id: book.id })
    await expect(author().submission.createBlankManuscript({ submissionId: book.id })).rejects.toThrow(/own DRAFT/)
    await chief().submission.makeDecision({ submissionId: book.id, decision: 'ACCEPT' })
    await advance(book.id, 'MANUSCRIPT_DELIVERY')
    await author().submission.createBlankManuscript({ submissionId: book.id })
    expect(await docText(book.id)).toContain('Bibliography')
    expect(await prisma.manuscript.count({ where: { submissionId: book.id } })).toBe(2)
    await expect(author().submission.createBlankManuscript({ submissionId: book.id })).rejects.toThrow(/already have a document for this stage/)
  })

  it('a journal article still opens blank', async () => {
    const article = await author().submission.create({ publicationId: fx.publicationId, title: 'A blank journal article', keywords: ['xx'], coAuthors: [] })
    await author().submission.createBlankManuscript({ submissionId: article.id })
    const xml = await docText(article.id)
    expect(xml).not.toContain('styles.xml')
    expect(xml).toContain('<w:body><w:p><w:r><w:t xml:space="preserve"> </w:t></w:r></w:p>')
  })
})
