// Roles for books, and the publisher-level role (X5).
//
// Like a guest editor, who is limited to the special issues they are named
// for, each of these roles works only within what it is assigned to: a
// publisher, a series (a book-series publication), a book or a chapter
// (RoleAssignment rows). The API's scoped database client applies the
// scope to every query, so anything outside it does not exist for them.
//
// ROLE_RULES says, for each role, what it sees and does; the permission
// tests (apps/api/test/book-roles.test.ts) check every entry against the
// real routers. UPLOAD_RIGHTS lists, for every role, who may upload a new
// version at which stage, start a submission for someone else, and bulk
// import.
import type { UserRole } from './auth.js'
import type { SubmissionStatus } from './submission.js'
import { WORKFLOW_KEYS, type WorkflowKey, type WorkflowPhase } from './workflows.js'

export const BOOK_ROLES = [
  'PUBLISHER_MANAGER', 'ACQUISITIONS_EDITOR', 'SERIES_EDITOR', 'VOLUME_EDITOR', 'CHAPTER_AUTHOR',
  'PROJECT_EDITOR', 'INDEXER', 'COVER_DESIGNER', 'RIGHTS_PERMISSIONS_MANAGER', 'ROYALTIES_MANAGER',
] as const satisfies readonly UserRole[]
export type BookRole = typeof BOOK_ROLES[number]
export const isBookRole = (role: string | null | undefined): role is BookRole =>
  !!role && (BOOK_ROLES as readonly string[]).includes(role)

/** What an assignment points at. A series is a book-series publication. */
export type RoleScope = 'publisher' | 'series' | 'book' | 'chapter'

/** Every workflow except the journal ones. */
export const BOOK_WORKFLOW_KEYS: readonly WorkflowKey[] =
  WORKFLOW_KEYS.filter(k => k !== 'journal-article' && k !== 'special-issue-article')

const BOOK_PRODUCTION: readonly SubmissionStatus[] = [
  'COPY_EDITING', 'ARTWORK_PROCESSING', 'TYPESETTING', 'PROOF_REVIEW', 'READY_FOR_ASSEMBLY', 'ASSEMBLY',
  'INDEXING', 'FINAL_PROOFS', 'APPROVED',
]

export type RoleRule = {
  label: string
  /** What its assignments point at. */
  scope: RoleScope
  /** Plain words for the settings page. */
  summary: string
  /** Which works it sees within its scope. */
  works: 'books' | 'all'
  /** The stages at which it sees them ('all': every stage). */
  stages: 'all' | readonly SubmissionStatus[]
  /** Workflow phases it may move works through (advance). */
  moves: readonly WorkflowPhase[]
  /** Opens manuscripts and files. */
  manuscripts: boolean
  /** Sees only the production side: no reviews, decisions or reports. */
  productionOnly: boolean
  /** Runs the editorial office for its works (reviewers, chasing). */
  editorial: boolean
  /** Runs production for its works (assign staff, files, typesetting). */
  production: boolean
  /** Uploads covers (cover assets) for its books. */
  covers?: boolean
  /** Records cleared permissions for borrowed material. */
  permissions?: boolean
  /** May assign these roles within its own scope. */
  assigns?: readonly BookRole[]
}

export const ROLE_RULES: Readonly<Record<BookRole, RoleRule>> = {
  PUBLISHER_MANAGER: {
    label: 'Publisher manager', scope: 'publisher',
    summary: "Runs one publisher's journals and book lists: the editorial office and production, starting submissions for authors and bulk imports. Editorial decisions stay with the editor-in-chief.",
    works: 'all', stages: 'all', moves: ['editorial', 'production'], manuscripts: true, productionOnly: false,
    editorial: true, production: true, permissions: true,
    assigns: ['ACQUISITIONS_EDITOR', 'SERIES_EDITOR', 'VOLUME_EDITOR', 'CHAPTER_AUTHOR', 'PROJECT_EDITOR', 'INDEXER', 'COVER_DESIGNER', 'RIGHTS_PERMISSIONS_MANAGER', 'ROYALTIES_MANAGER'],
  },
  ACQUISITIONS_EDITOR: {
    label: 'Acquisitions editor', scope: 'series',
    summary: 'Commissions books for a series or book list: proposals, readers, contracts and manuscript delivery. No production.',
    works: 'books', stages: 'all', moves: ['editorial'], manuscripts: true, productionOnly: false,
    editorial: true, production: false, assigns: ['VOLUME_EDITOR', 'CHAPTER_AUTHOR'],
  },
  SERIES_EDITOR: {
    label: 'Series editor', scope: 'series',
    summary: 'Reads and comments on the proposals and manuscripts in their series. Moves nothing on.',
    works: 'books', stages: 'all', moves: [], manuscripts: true, productionOnly: false,
    editorial: false, production: false,
  },
  VOLUME_EDITOR: {
    label: 'Volume editor', scope: 'book',
    summary: 'Edits one edited volume: sees every chapter, finds readers, moves chapters through review and writes the front matter. Decisions stay with the editor-in-chief.',
    works: 'books', stages: 'all', moves: ['editorial'], manuscripts: true, productionOnly: false,
    editorial: true, production: false, assigns: ['CHAPTER_AUTHOR'],
  },
  CHAPTER_AUTHOR: {
    label: 'Chapter author', scope: 'chapter',
    summary: 'Writes one chapter of a volume, as its author: nothing else of the book.',
    works: 'books', stages: 'all', moves: [], manuscripts: true, productionOnly: false,
    editorial: false, production: false,
  },
  PROJECT_EDITOR: {
    label: 'Project editor', scope: 'book',
    summary: "Runs a book's production, from manuscript delivery to final proofs: copyediting, artwork, typesetting, proofs and the index.",
    works: 'books', stages: ['MANUSCRIPT_DELIVERY', 'DEVELOPMENTAL_EDIT', 'CHAPTERS_IN_PROGRESS', ...BOOK_PRODUCTION, 'PUBLISHED'],
    moves: ['production'], manuscripts: true, productionOnly: true, editorial: false, production: true,
    permissions: true, assigns: ['INDEXER', 'COVER_DESIGNER'],
  },
  INDEXER: {
    label: 'Indexer', scope: 'book',
    summary: "Works on a book's page proofs and delivers its index.",
    works: 'books', stages: ['TYPESETTING', 'PROOF_REVIEW', 'INDEXING', 'FINAL_PROOFS'],
    moves: [], manuscripts: true, productionOnly: true, editorial: false, production: false,
  },
  COVER_DESIGNER: {
    label: 'Cover designer', scope: 'book',
    summary: "Designs a book's cover: sees the book from artwork to approval and uploads cover files.",
    works: 'books', stages: ['ARTWORK_PROCESSING', 'TYPESETTING', 'PROOF_REVIEW', 'INDEXING', 'FINAL_PROOFS', 'APPROVED'],
    moves: [], manuscripts: false, productionOnly: true, editorial: false, production: false, covers: true,
  },
  RIGHTS_PERMISSIONS_MANAGER: {
    label: 'Rights and permissions manager', scope: 'publisher',
    summary: "Clears permissions for borrowed figures and quotations across one publisher's works. No editorial or production moves.",
    works: 'all', stages: 'all', moves: [], manuscripts: true, productionOnly: true, editorial: false, production: false,
    permissions: true,
  },
  ROYALTIES_MANAGER: {
    label: 'Royalties manager', scope: 'publisher',
    summary: "Sees one publisher's books and their contributors, for royalty statements (K4). No manuscripts.",
    works: 'books', stages: 'all', moves: [], manuscripts: false, productionOnly: true, editorial: false, production: false,
  },
}

/** Sees the work at this stage? */
export function roleSeesStage(role: BookRole, status: string): boolean {
  const s = ROLE_RULES[role].stages
  return s === 'all' || (s as readonly string[]).includes(status)
}

// ── Upload rights, for every role ─────────────────────────

export type UploadRight = {
  /** A new manuscript version: at any stage, where the workflow lets the
   *  author's side write, at the stages listed, or never. */
  newVersion: 'any' | 'author-stages' | readonly SubmissionStatus[] | 'none'
  /** Start a submission for a named author (B7). */
  onBehalf: boolean
  /** Bulk import (Settings › Import structure). */
  bulkImport: boolean
  /** In these workflow phases a new version waits for a production
   *  editor or publisher manager to approve it (MANUSCRIPT_APPROVER_ROLES)
   *  before it replaces the manuscript in use. */
  approvalIn?: readonly WorkflowPhase[]
}

/** Once a work is in production (with the vendor, from copyediting on) or
 *  closed, the author's side cannot replace the manuscript on their own:
 *  the publisher's production editor or publisher manager approves the new
 *  version first (user decision 2026-12-15). */
export const AUTHOR_APPROVAL_PHASES: readonly WorkflowPhase[] = ['production', 'closed']

/** Who approves a new version proposed by the author's side. Vendors do
 *  not: the decision stays with the publisher. */
export const MANUSCRIPT_APPROVER_ROLES: readonly UserRole[] =
  ['SUPER_ADMIN', 'EDITOR_IN_CHIEF', 'PRODUCTION_EDITOR', 'PUBLISHER_MANAGER']
export const isManuscriptApprover = (role: string | null | undefined): boolean =>
  !!role && (MANUSCRIPT_APPROVER_ROLES as readonly string[]).includes(role)

const none: UploadRight = { newVersion: 'none', onBehalf: false, bulkImport: false }
const staff: UploadRight = { newVersion: 'any', onBehalf: false, bulkImport: false }

export const UPLOAD_RIGHTS: Readonly<Record<UserRole, UploadRight>> = {
  SUPER_ADMIN: { newVersion: 'any', onBehalf: true, bulkImport: true },
  EDITOR_IN_CHIEF: { newVersion: 'any', onBehalf: true, bulkImport: true },
  SECTION_EDITOR: { newVersion: 'any', onBehalf: true, bulkImport: false },
  MANAGING_EDITOR: { newVersion: 'any', onBehalf: true, bulkImport: false },
  GUEST_EDITOR: staff,
  PRODUCTION_EDITOR: staff,
  VENDOR_MANAGER: staff,
  COPY_EDITOR: staff,
  ARTWORK_EDITOR: none,
  TYPESETTER: none,
  PROOF_READER: none,
  PEER_REVIEWER: none,
  // Their own work, at any stage (the caller checks it is theirs), but from
  // production on only with the publisher's approval; co-authors only where
  // the workflow lets the author's side write.
  AUTHOR: { newVersion: 'any', onBehalf: false, bulkImport: false, approvalIn: AUTHOR_APPROVAL_PHASES },
  CO_AUTHOR: { newVersion: 'author-stages', onBehalf: false, bulkImport: false, approvalIn: AUTHOR_APPROVAL_PHASES },
  READER: none,
  RESEARCH_INTEGRITY_OFFICER: none,
  FINANCE_MANAGER: none,
  MARKETING_MANAGER: none,
  BOARD_MEMBER: none,
  PUBLISHER_MANAGER: { newVersion: 'any', onBehalf: true, bulkImport: true },
  ACQUISITIONS_EDITOR: {
    newVersion: ['DRAFT', 'PROPOSAL_REVIEW', 'REVISION_REQUIRED', 'CONTRACT', 'MANUSCRIPT_DELIVERY'],
    onBehalf: true, bulkImport: false,
  },
  SERIES_EDITOR: { newVersion: 'none', onBehalf: true, bulkImport: false },
  VOLUME_EDITOR: { newVersion: 'author-stages', onBehalf: true, bulkImport: false },
  CHAPTER_AUTHOR: { newVersion: 'author-stages', onBehalf: false, bulkImport: false, approvalIn: AUTHOR_APPROVAL_PHASES },
  PROJECT_EDITOR: { newVersion: ['MANUSCRIPT_DELIVERY', 'DEVELOPMENTAL_EDIT', ...BOOK_PRODUCTION], onBehalf: false, bulkImport: false },
  INDEXER: { newVersion: ['INDEXING'], onBehalf: false, bulkImport: false },
  COVER_DESIGNER: none,
  RIGHTS_PERMISSIONS_MANAGER: none,
  ROYALTIES_MANAGER: none,
}

/** May this role upload a new manuscript version at this stage?
 *  ``authorWrites``: the workflow lets the author's side write here. Who
 *  the user is (the author, an assigned editor) is checked by the caller. */
/** Does a new version uploaded now wait for approval? ``authorSide``: the
 *  uploader is the work's author (whatever their role) or an author role. */
export function uploadNeedsApproval(role: UserRole, authorSide: boolean, phase: WorkflowPhase | undefined): boolean {
  if (!phase) return false
  const phases = authorSide ? AUTHOR_APPROVAL_PHASES : UPLOAD_RIGHTS[role].approvalIn ?? []
  return phases.includes(phase)
}

export function mayUploadVersion(role: UserRole, status: string, authorWrites: boolean): boolean {
  const r = UPLOAD_RIGHTS[role].newVersion
  if (r === 'any') return true
  if (r === 'none') return false
  if (r === 'author-stages') return authorWrites
  return (r as readonly string[]).includes(status)
}
