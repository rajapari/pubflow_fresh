// Who may read, comment on, suggest changes to or edit which file, at which
// stage (W19). One declaration, written row by row from the roadmap's
// "Who uses which workspace, stage by stage" table (section W), for the
// journal and the book workflow. The online editor takes its mode from it
// (comment only, tracked changes only, or full editing), the workspace shell
// (W1) will show each file at its level, and apps/api/test/permissions.test.ts
// checks every row.
//
// What a person can see at all is decided first (the scoped database
// client, canAccessManuscript): this only says what they may do with a file
// of a work they can see. Seeing it means reading it.
//
// Roles the table names that PubFlow does not have as roles are held by the
// nearest one: language editor → copy editor; corrections operator,
// interior designer, ebook developer → typesetter; graphic artist,
// illustrator → artwork editor; picture researcher → rights and permissions
// manager; metadata manager and print buyer → production editor (journals)
// or project editor (books); copywriter → marketing manager; corrections
// coordinator → research integrity officer; handling editor → section,
// managing or guest editor (and the volume and acquisitions editors for
// books); proposal and manuscript readers → peer reviewers.
import type { UserRole } from './auth.js'
import type { SubmissionStatus } from './submission.js'
import { authorWritesAt, workflowFor } from './workflows.js'

export const ACCESS_LEVELS = ['none', 'read', 'comment', 'suggest', 'edit'] as const
export type Access = typeof ACCESS_LEVELS[number]
const rank = (a: Access) => ACCESS_LEVELS.indexOf(a)
export const atLeast = (a: Access, b: Access): boolean => rank(a) >= rank(b)

/** The files a workspace opens (section W's editors in brackets). */
export const FILE_KINDS = [
  'manuscript', // Word, ODT, LaTeX, Markdown (W3, W6)
  'master',     // the JATS or BITS master (W4, W5)
  'artwork',    // figures (W7, W8, W9)
  'cover',      // the book or issue cover (W14)
  'proof',      // page proofs: marks become corrections (W10)
  'template',   // page templates (W11)
  'epub',       // the ebook (W12)
  'index',      // the book index (W13)
  'metadata',   // titles, people, ISBNs, print specification, blurbs (W15)
] as const
export type FileKind = typeof FILE_KINDS[number]

/** The rows of the stage table. */
export const STAGE_ROWS = [
  'commissioning', 'submission', 'peer-review', 'revision', 'copyediting', 'artwork',
  'typesetting', 'proofing', 'publishing', 'print', 'marketing', 'post-publication',
] as const
export type StageRow = typeof STAGE_ROWS[number]

export type Flow = 'journal' | 'book'
export const flowOf = (workflowKey: string | null | undefined): Flow =>
  !workflowKey || workflowKey === 'journal-article' || workflowKey === 'special-issue-article' ? 'journal' : 'book'

const JOURNAL_ROWS: Partial<Record<SubmissionStatus, readonly StageRow[]>> = {
  DRAFT: ['submission'], SUBMITTED: ['submission'],
  DESK_REVIEW: ['peer-review'], PEER_REVIEW: ['peer-review'], REVISED: ['peer-review'],
  REVISION_REQUIRED: ['revision'],
  ACCEPTED: ['copyediting'], COPY_EDITING: ['copyediting'],
  ARTWORK_PROCESSING: ['artwork'], TYPESETTING: ['typesetting'], PROOF_REVIEW: ['proofing'],
  APPROVED: ['publishing', 'print'], PUBLISHED: ['marketing', 'post-publication'],
}
const BOOK_ROWS: Partial<Record<SubmissionStatus, readonly StageRow[]>> = {
  // A book starts as a proposal; a chapter or entry as a submission.
  DRAFT: ['commissioning'], PROPOSAL_REVIEW: ['commissioning', 'peer-review'], CONTRACT: ['commissioning'],
  SUBMITTED: ['submission'], MANUSCRIPT_DELIVERY: ['submission'], CHAPTERS_IN_PROGRESS: ['submission'],
  ENTRIES_IN_PROGRESS: ['submission'], VOLUMES_IN_PROGRESS: ['submission'],
  DESK_REVIEW: ['peer-review'], PEER_REVIEW: ['peer-review'], REVISED: ['peer-review'],
  SENSITIVITY_READ: ['peer-review'], FACT_CHECK: ['peer-review'], LEGAL_READ: ['peer-review'],
  REVISION_REQUIRED: ['revision'],
  DEVELOPMENTAL_EDIT: ['copyediting'], STRUCTURAL_EDIT: ['copyediting'], LINE_EDIT: ['copyediting'],
  ACCEPTED: ['copyediting'], COPY_EDITING: ['copyediting'],
  ARTWORK_PROCESSING: ['artwork'],
  TYPESETTING: ['typesetting'], READY_FOR_ASSEMBLY: ['typesetting'], ASSEMBLY: ['typesetting'],
  // The index is made on page proofs.
  INDEXING: ['typesetting', 'proofing'],
  PROOF_REVIEW: ['proofing'], FINAL_PROOFS: ['proofing'],
  APPROVED: ['publishing', 'print'], PUBLISHED: ['marketing', 'post-publication'],
}

/** The stage-table rows a work is in at this status. */
export function rowsFor(status: string, workflowKey: string | null | undefined): readonly StageRow[] {
  const flow = flowOf(workflowKey)
  if (flow === 'book' && workflowFor(workflowKey).childOnly && status === 'DRAFT') return ['submission']
  return (flow === 'journal' ? JOURNAL_ROWS : BOOK_ROWS)[status as SubmissionStatus] ?? []
}

export type Grant = {
  row: StageRow
  flow: Flow
  roles: readonly UserRole[]
  file: FileKind
  level: Access
  /** Only on the person's own work (they wrote it, or a co-author with edit
   *  access, or a chapter author assigned to it). */
  own?: boolean
  /** Only where the workflow lets the author's side write. */
  authorWrites?: boolean
}

const g = (row: StageRow, flow: Flow, roles: readonly UserRole[], file: FileKind, level: Access, extra: Partial<Grant> = {}): Grant =>
  ({ row, flow, roles, file, level, ...extra })
const both = (row: StageRow, roles: readonly UserRole[], file: FileKind, level: Access, extra: Partial<Grant> = {}): Grant[] =>
  [g(row, 'journal', roles, file, level, extra), g(row, 'book', roles, file, level, extra)]

const AUTHORS: readonly UserRole[] = ['AUTHOR', 'CO_AUTHOR', 'CHAPTER_AUTHOR']
const HANDLING: readonly UserRole[] = ['SECTION_EDITOR', 'MANAGING_EDITOR', 'GUEST_EDITOR']
const BOOK_HANDLING: readonly UserRole[] = ['ACQUISITIONS_EDITOR', 'VOLUME_EDITOR']
/** Run production and may correct any production file. */
// The same people who manage production (PRODUCTION_MANAGER_ROLES).
const JOURNAL_PRODUCTION: readonly UserRole[] = ['SECTION_EDITOR', 'PRODUCTION_EDITOR', 'VENDOR_MANAGER', 'PUBLISHER_MANAGER']
const BOOK_PRODUCTION: readonly UserRole[] = ['SECTION_EDITOR', 'PRODUCTION_EDITOR', 'VENDOR_MANAGER', 'PUBLISHER_MANAGER', 'PROJECT_EDITOR']
const PRODUCTION_ROWS: readonly StageRow[] = ['copyediting', 'artwork', 'typesetting', 'proofing', 'publishing', 'print']
const SUPERVISORS: readonly UserRole[] = ['SUPER_ADMIN', 'EDITOR_IN_CHIEF']

export const PERMISSION_MATRIX: readonly Grant[] = [
  // The editor-in-chief (and the super admin) may correct any file at any
  // stage of a work still in progress or published.
  ...STAGE_ROWS.flatMap(row => FILE_KINDS.flatMap(file => both(row, SUPERVISORS, file, 'edit'))),

  // The author's side writes where the workflow lets it (a draft, a
  // revision, a book's manuscript delivery, a volume's front matter), and
  // keeps the work's details up to date there (W15).
  ...STAGE_ROWS.flatMap(row => [
    ...both(row, AUTHORS, 'manuscript', 'edit', { own: true, authorWrites: true }),
    ...both(row, AUTHORS, 'metadata', 'edit', { own: true, authorWrites: true }),
  ]),
  // A volume editor writes the volume's own front matter where it is written.
  ...STAGE_ROWS.map(row => g(row, 'book', ['VOLUME_EDITOR'], 'manuscript', 'edit', { authorWrites: true })),

  // 1 Commissioning. Journal: the guest editor's special-issue proposal is a
  // form, not a file of a submission, and the board reads it in the review
  // workspace (A1, A3). Book: acquisitions editor writes the proposal (W3);
  // series editor and board read and comment (W16).
  g('commissioning', 'book', ['ACQUISITIONS_EDITOR'], 'manuscript', 'edit'),
  g('commissioning', 'book', ['ACQUISITIONS_EDITOR'], 'metadata', 'edit'),
  g('commissioning', 'book', ['SERIES_EDITOR'], 'manuscript', 'comment'),

  // 2 Submission. Journal: author: metadata (W15) and manuscript fixes
  // before submitting (above). Book: chapter authors write their chapter
  // (above); the volume editor comments on chapters (W3).
  g('submission', 'book', ['VOLUME_EDITOR'], 'manuscript', 'comment'),
  ...both('submission', HANDLING, 'manuscript', 'comment'),

  // 3 Peer review. Journal: reviewers annotate (W16); the handling editor
  // reads, comments and writes the decision letter. Book: proposal and
  // manuscript readers and the series editor annotate (W16).
  ...both('peer-review', ['PEER_REVIEWER'], 'manuscript', 'comment'),
  ...both('peer-review', HANDLING, 'manuscript', 'comment'),
  g('peer-review', 'book', [...BOOK_HANDLING, 'SERIES_EDITOR'], 'manuscript', 'comment'),

  // Revision: the author or chapter authors revise, with tracked changes
  // (above: author-writes stages).
  ...both('revision', HANDLING, 'manuscript', 'comment'),
  g('revision', 'book', BOOK_HANDLING, 'manuscript', 'comment'),

  // 5 Copyediting. Journal: copyeditor with tracked changes (W3) or in the
  // master (W4); language editor (copy editor) the same; the author answers
  // queries. Book: copyeditor and project editor in the master (W4) with the
  // style sheet; the author answers queries.
  ...both('copyediting', ['COPY_EDITOR'], 'manuscript', 'suggest'),
  ...both('copyediting', ['COPY_EDITOR'], 'master', 'suggest'),
  g('copyediting', 'book', ['PROJECT_EDITOR'], 'master', 'suggest'),
  ...both('copyediting', AUTHORS, 'manuscript', 'comment', { own: true }),
  ...both('copyediting', AUTHORS, 'master', 'comment', { own: true }),

  // 6 Artwork. Journal: artwork editor (W7, W8, W9); the author replaces
  // figures asked for. Book: graphic artist and illustrator (artwork
  // editor); picture researcher keeps the credits (rights manager); cover
  // designer (W14).
  ...both('artwork', ['ARTWORK_EDITOR'], 'artwork', 'edit'),
  ...both('artwork', AUTHORS, 'artwork', 'edit', { own: true }),
  g('artwork', 'book', ['RIGHTS_PERMISSIONS_MANAGER'], 'artwork', 'comment'),
  g('artwork', 'book', ['COVER_DESIGNER'], 'cover', 'edit'),

  // 7 Typesetting. Journal: typesetter in the master (W4, W5), LaTeX titles
  // (W6), templates (W11). Book: typesetter (W4, W11), interior designer
  // (typesetter, W11), indexer (W13).
  ...both('typesetting', ['TYPESETTER'], 'master', 'edit'),
  g('typesetting', 'journal', ['TYPESETTER'], 'manuscript', 'edit'),
  ...both('typesetting', ['TYPESETTER'], 'template', 'edit'),
  g('typesetting', 'book', ['INDEXER'], 'index', 'edit'),
  g('typesetting', 'book', ['COVER_DESIGNER'], 'cover', 'edit'),

  // 8 Proofing. Journal: author, proofreader and editor mark the proof
  // (W10); the corrections operator (typesetter) applies them in the master.
  // Book: author, proofreader and project editor per proof round (W10);
  // the indexer works on the page proofs (W13).
  ...both('proofing', AUTHORS, 'proof', 'comment', { own: true }),
  ...both('proofing', ['PROOF_READER'], 'proof', 'comment'),
  g('proofing', 'journal', ['SECTION_EDITOR', 'PRODUCTION_EDITOR'], 'proof', 'comment'),
  g('proofing', 'book', ['PROJECT_EDITOR'], 'proof', 'comment'),
  ...both('proofing', ['TYPESETTER'], 'master', 'edit'),
  g('proofing', 'book', ['INDEXER'], 'index', 'edit'),
  g('proofing', 'book', ['INDEXER'], 'proof', 'read'),
  g('proofing', 'book', ['COVER_DESIGNER'], 'cover', 'edit'),

  // 9 Publishing. Journal: production editor and metadata manager (W15,
  // W5). Book: metadata manager (W15: ISBN, ONIX); ebook developer
  // (typesetter, W12).
  g('publishing', 'journal', ['PRODUCTION_EDITOR'], 'metadata', 'edit'),
  g('publishing', 'journal', ['PRODUCTION_EDITOR'], 'master', 'edit'),
  g('publishing', 'book', ['PROJECT_EDITOR', 'PRODUCTION_EDITOR'], 'metadata', 'edit'),
  g('publishing', 'book', ['TYPESETTER'], 'epub', 'edit'),

  // 10 Print. Journal: production editor fills the print specification and
  // makes the final check (W10). Book: print buyer (project editor) the
  // specification; cover designer the final cover (W14).
  g('print', 'journal', ['PRODUCTION_EDITOR'], 'metadata', 'edit'),
  g('print', 'journal', ['PRODUCTION_EDITOR'], 'proof', 'comment'),
  g('print', 'book', ['PROJECT_EDITOR', 'PRODUCTION_EDITOR'], 'metadata', 'edit'),
  g('print', 'book', ['COVER_DESIGNER'], 'cover', 'edit'),

  // 11 Marketing. Journal: the promo kit is not a file of the article (it
  // has its own page). Book: copywriter (marketing manager) drafts the blurb
  // and biographies tied to the ONIX fields (K7).
  g('marketing', 'book', ['MARKETING_MANAGER'], 'metadata', 'suggest'),

  // Post-publication. Journal: corrections coordinator (research integrity
  // officer) for the corrected version (W4) and the notice (W3). Book:
  // project editor for reprint corrections and new editions (W4).
  g('post-publication', 'journal', ['RESEARCH_INTEGRITY_OFFICER'], 'master', 'edit'),
  g('post-publication', 'journal', ['RESEARCH_INTEGRITY_OFFICER'], 'manuscript', 'edit'),
  g('post-publication', 'book', ['PROJECT_EDITOR'], 'master', 'edit'),

  // Whoever runs production may correct the production files while it
  // runs: with tracked changes in copyediting (rule 7), outright after it.
  ...PRODUCTION_ROWS.flatMap(row => (['manuscript', 'master', 'artwork', 'metadata'] as const).flatMap(file => {
    const level: Access = row === 'copyediting' && (file === 'manuscript' || file === 'master') ? 'suggest' : 'edit'
    return [g(row, 'journal', JOURNAL_PRODUCTION, file, level), g(row, 'book', BOOK_PRODUCTION, file, level)]
  })),
  // …and they mark the proofs.
  ...PRODUCTION_ROWS.flatMap(row => [
    g(row, 'journal', JOURNAL_PRODUCTION, 'proof', 'comment'), g(row, 'book', BOOK_PRODUCTION, 'proof', 'comment'),
  ]),
]

/** A proof is never edited as a file: marks on it become structured
 *  corrections to the master (rule 2, H1, H3). */
const CAP: Partial<Record<FileKind, Access>> = { proof: 'comment' }

export type AccessQuestion = {
  role: UserRole
  status: string
  workflowKey: string | null | undefined
  file: FileKind
  /** The person can see the work (scoped client, canAccessManuscript). */
  canSee: boolean
  /** Their own work: they wrote it, a co-author with edit access, or the
   *  chapter author assigned to it. */
  own?: boolean
}

/** The most this person may do with this file now. */
export function fileAccess(q: AccessQuestion): Access {
  if (!q.canSee) return 'none'
  const flow = flowOf(q.workflowKey)
  const rows = rowsFor(q.status, q.workflowKey)
  const writes = authorWritesAt(workflowFor(q.workflowKey), q.status)
  let best: Access = 'read'
  for (const gr of PERMISSION_MATRIX) {
    if (gr.flow !== flow || gr.file !== q.file || !rows.includes(gr.row) || !gr.roles.includes(q.role)) continue
    if (gr.own && !q.own) continue
    if (gr.authorWrites && !writes) continue
    if (rank(gr.level) > rank(best)) best = gr.level
  }
  const cap = CAP[q.file]
  return cap && rank(best) > rank(cap) ? cap : best
}

/** Every file kind at once (the workspace shell, W1). */
export function filesAccess(q: Omit<AccessQuestion, 'file'>): Record<FileKind, Access> {
  return Object.fromEntries(FILE_KINDS.map(file => [file, fileAccess({ ...q, file })])) as Record<FileKind, Access>
}

/** The online editor's settings for a level (ONLYOFFICE): full editing,
 *  tracked changes only, comments only, or reading. */
export function editorMode(level: Access): { mode: 'edit' | 'view'; edit: boolean; review: boolean; comment: boolean } {
  switch (level) {
    case 'edit': return { mode: 'edit', edit: true, review: true, comment: true }
    case 'suggest': return { mode: 'edit', edit: false, review: true, comment: true }
    case 'comment': return { mode: 'edit', edit: false, review: false, comment: true }
    default: return { mode: 'view', edit: false, review: false, comment: false }
  }
}
