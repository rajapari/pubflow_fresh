// Workflow definitions (X4). Each kind of work — journal article, special-
// issue article, book, textbook, edited volume, chapter — follows its own
// definition: its stages (with the phase, roles and bots of each), the moves
// allowed between them, which action makes each move, and the gates a move
// must pass. The API asks an article's definition before every status
// change, so a new workflow is a new definition, not new code.
//
// The journal definition reproduces the status machine PubFlow always had
// (VALID_TRANSITIONS is derived from it, and a test pins it).
import type { SubmissionStatus } from './submission.js'

/** How a move is made. Each has its own place in the app. */
export type WorkflowAction =
  | 'submit'             // the author submits or resubmits
  | 'reopen'             // the author takes a submission back to draft
  | 'withdraw'           // the author or the editor-in-chief withdraws it
  | 'decision'           // an editorial decision (editor-in-chief)
  | 'advance'            // a generic "move to the next stage"
  | 'assign-copyeditor'  // assigning a copy editor starts copyediting
  | 'approve-copyedit'   // approving the copy edit ends it
  | 'start-proof'        // assigning a proofreader starts proof review
  | 'proof-outcome'      // the proofreaders' verdict
  | 'publish-issue'      // publishing the issue the article is in
  | 'volume-published'   // a chapter, when its edited volume is published

/** Checks a move must pass. Each is implemented once, in the API. */
export type WorkflowGate =
  | 'manuscript'         // a manuscript file is uploaded
  | 'licence'            // a licence is chosen and copyright agreed
  | 'copyedit-approved'  // a copy edit has been approved
  | 'artwork-reviewed'   // every file approved (a warning the editor can acknowledge)
  | 'print-preflight'    // the print PDF passed preflight
  | 'proof-approved'     // a proofreader approved the proof
  | 'chapters-ready'     // every chapter of the volume is ready for assembly

/** Who moves an article on at a stage. Production staff move only
 *  production stages; the editorial office (managing and guest editors)
 *  only editorial ones. */
export type WorkflowPhase = 'author' | 'editorial' | 'production' | 'closed'

export type WorkflowStage = {
  status: SubmissionStatus
  phase: WorkflowPhase
  /** Who works on the article at this stage. */
  roles: readonly string[]
  /** Tools (by manifest key) that run when an article enters the stage. */
  bots: readonly string[]
}

export type WorkflowTransition = {
  from: SubmissionStatus
  to: SubmissionStatus
  action: WorkflowAction
  gates?: readonly WorkflowGate[]
  /** Only this role and above may make the move. */
  minRole?: 'EDITOR_IN_CHIEF'
}

export type EditorialDecisionKey = 'ACCEPT' | 'MINOR_REVISION' | 'MAJOR_REVISION' | 'REJECT' | 'DESK_REJECT'

export type WorkflowDefinition = {
  key: WorkflowKey
  name: string
  version: string
  /** Publication types whose articles may follow it. */
  publicationTypes: readonly ('JOURNAL' | 'PROCEEDINGS' | 'BOOK' | 'BOOK_SERIES')[]
  initial: SubmissionStatus
  stages: readonly WorkflowStage[]
  transitions: readonly WorkflowTransition[]
  /** Where each editorial decision leads. */
  decisions: Readonly<Partial<Record<EditorialDecisionKey, SubmissionStatus>>>
  /** Where the proofreaders' verdict leads. */
  proofOutcomes?: { approved: SubmissionStatus; changes: SubmissionStatus }
  /** A chapter: the stage at which it is ready to join its volume. */
  joinsParentAt?: SubmissionStatus
  /** A volume: the stage at which it waits for its chapters. */
  waitsForChildrenAt?: SubmissionStatus
  /** Who may follow it as a child (chapters of an edited volume). */
  childWorkflow?: WorkflowKey
}

export const WORKFLOW_KEYS = ['journal-article', 'special-issue-article', 'book', 'textbook', 'edited-volume', 'chapter'] as const
export type WorkflowKey = typeof WORKFLOW_KEYS[number]

// ── Building blocks ─────────────────────────────────────

const AUTHOR = ['AUTHOR'] as const
const EDITORIAL = ['EDITOR_IN_CHIEF', 'SECTION_EDITOR', 'MANAGING_EDITOR', 'GUEST_EDITOR'] as const
const PRODUCTION = ['EDITOR_IN_CHIEF', 'SECTION_EDITOR', 'PRODUCTION_EDITOR', 'VENDOR_MANAGER'] as const
const NOBODY = [] as const

const stage = (status: SubmissionStatus, phase: WorkflowPhase, roles: readonly string[], bots: readonly string[] = []): WorkflowStage =>
  ({ status, phase, roles, bots })
const t = (from: SubmissionStatus, to: SubmissionStatus, action: WorkflowAction, extra: Partial<WorkflowTransition> = {}): WorkflowTransition =>
  ({ from, to, action, ...extra })

const SUBMISSION_BOTS = ['completeness', 'screening', 'similarity', 'references', 'integrity', 'ethics', 'data-availability', 'license', 'permissions', 'intake-classify']
const REVISION_BOTS = ['revision-diff', 'rebuttal', 'references', 'integrity', 'permissions']
const COPYEDIT_BOTS = ['style-manual', 'reference-style', 'author-queries']
const ARTWORK_BOTS = ['artwork-qa', 'alt-text']

const JOURNAL_DECISIONS = {
  ACCEPT: 'ACCEPTED', MINOR_REVISION: 'REVISION_REQUIRED', MAJOR_REVISION: 'REVISION_REQUIRED',
  REJECT: 'REJECTED', DESK_REJECT: 'REJECTED',
} as const

/** Copyediting through proofs: shared by every workflow that typesets. */
function productionMoves(proofApproved: SubmissionStatus): WorkflowTransition[] {
  return [
    t('COPY_EDITING', 'ARTWORK_PROCESSING', 'approve-copyedit'),
    t('COPY_EDITING', 'ARTWORK_PROCESSING', 'advance', { gates: ['copyedit-approved'] }),
    t('ARTWORK_PROCESSING', 'TYPESETTING', 'advance', { gates: ['artwork-reviewed'] }),
    t('TYPESETTING', 'PROOF_REVIEW', 'start-proof', { gates: ['print-preflight'] }),
    t('TYPESETTING', 'PROOF_REVIEW', 'advance', { gates: ['print-preflight'] }),
    t('PROOF_REVIEW', proofApproved, 'proof-outcome'),
    t('PROOF_REVIEW', proofApproved, 'advance', { gates: ['proof-approved'] }),
    t('PROOF_REVIEW', 'TYPESETTING', 'proof-outcome'),
    t('PROOF_REVIEW', 'TYPESETTING', 'advance'),
  ]
}
const productionStages = (): WorkflowStage[] => [
  stage('COPY_EDITING', 'production', [...PRODUCTION, 'COPY_EDITOR'], COPYEDIT_BOTS),
  stage('ARTWORK_PROCESSING', 'production', [...PRODUCTION, 'ARTWORK_EDITOR'], ARTWORK_BOTS),
  stage('TYPESETTING', 'production', [...PRODUCTION, 'TYPESETTER']),
  stage('PROOF_REVIEW', 'production', [...PRODUCTION, 'PROOF_READER', 'AUTHOR']),
]
const closedStages = (published = true): WorkflowStage[] => [
  ...(published ? [stage('PUBLISHED', 'closed', NOBODY, ['promo-kit'])] : []),
  stage('REJECTED', 'closed', NOBODY),
  stage('WITHDRAWN', 'closed', NOBODY),
]

// ── Journal article: the flow PubFlow always had ────────

const journalArticle: WorkflowDefinition = {
  key: 'journal-article',
  name: 'Journal article',
  version: '1.0.0',
  publicationTypes: ['JOURNAL', 'PROCEEDINGS'],
  initial: 'DRAFT',
  stages: [
    stage('DRAFT', 'author', AUTHOR),
    stage('SUBMITTED', 'editorial', EDITORIAL, SUBMISSION_BOTS),
    // Reviewers may be invited from desk review on.
    stage('DESK_REVIEW', 'editorial', [...EDITORIAL, 'PEER_REVIEWER']),
    stage('PEER_REVIEW', 'editorial', [...EDITORIAL, 'PEER_REVIEWER']),
    stage('REVISION_REQUIRED', 'author', AUTHOR),
    stage('REVISED', 'editorial', [...EDITORIAL, 'PEER_REVIEWER'], REVISION_BOTS),
    stage('ACCEPTED', 'production', PRODUCTION, ['apc-invoice']),
    ...productionStages(),
    stage('APPROVED', 'production', PRODUCTION),
    stage('PUBLISHED', 'closed', NOBODY, ['promo-kit', 'archival']),
    stage('REJECTED', 'closed', NOBODY),
    stage('WITHDRAWN', 'closed', NOBODY),
  ],
  transitions: [
    t('DRAFT', 'SUBMITTED', 'submit', { gates: ['manuscript', 'licence'] }),
    t('DRAFT', 'WITHDRAWN', 'withdraw'),
    // The author may reopen a submission until editorial review begins.
    t('SUBMITTED', 'DRAFT', 'reopen'),
    t('SUBMITTED', 'DESK_REVIEW', 'advance'),
    // …and the editorial office may hand it back to the author.
    t('SUBMITTED', 'DRAFT', 'advance'),
    t('SUBMITTED', 'REJECTED', 'decision'),
    // Withdrawal is possible until acceptance; after that it is a
    // retraction-style editorial matter, not a workflow step.
    t('SUBMITTED', 'WITHDRAWN', 'withdraw'),
    t('DESK_REVIEW', 'PEER_REVIEW', 'advance'),
    t('DESK_REVIEW', 'REVISION_REQUIRED', 'decision'),
    t('DESK_REVIEW', 'REJECTED', 'decision'),
    t('DESK_REVIEW', 'WITHDRAWN', 'withdraw'),
    t('PEER_REVIEW', 'REVISION_REQUIRED', 'decision'),
    t('PEER_REVIEW', 'ACCEPTED', 'decision'),
    t('PEER_REVIEW', 'REJECTED', 'decision'),
    t('PEER_REVIEW', 'WITHDRAWN', 'withdraw'),
    t('REVISION_REQUIRED', 'REVISED', 'submit', { gates: ['manuscript', 'licence'] }),
    t('REVISION_REQUIRED', 'WITHDRAWN', 'withdraw'),
    t('REVISED', 'PEER_REVIEW', 'advance'),
    t('REVISED', 'ACCEPTED', 'decision'),
    t('REVISED', 'REJECTED', 'decision'),
    t('REVISED', 'WITHDRAWN', 'withdraw'),
    t('ACCEPTED', 'COPY_EDITING', 'assign-copyeditor'),
    ...productionMoves('APPROVED'),
    t('APPROVED', 'PUBLISHED', 'publish-issue'),
  ],
  decisions: JOURNAL_DECISIONS,
  proofOutcomes: { approved: 'APPROVED', changes: 'TYPESETTING' },
}

// Special issues run the same flow; guest editors' reach is limited to their
// issue by the scoped database client. Its own key lets a publisher change
// it later without touching regular articles.
const specialIssueArticle: WorkflowDefinition = {
  ...journalArticle,
  key: 'special-issue-article',
  name: 'Special-issue article',
}

// ── Books ────────────────────────────────────────────────
// Proposal → review → contract → manuscript → copyedit → artwork →
// typesetting → first proofs → index → final proofs → publication.

const proposalStages = (): WorkflowStage[] => [
  stage('DRAFT', 'author', AUTHOR),
  stage('PROPOSAL_REVIEW', 'editorial', [...EDITORIAL, 'PEER_REVIEWER', 'BOARD_MEMBER']),
  stage('REVISION_REQUIRED', 'author', AUTHOR),
  stage('CONTRACT', 'editorial', EDITORIAL),
]
const proposalMoves = (): WorkflowTransition[] => [
  // A proposal is a document; licence and copyright come with the contract.
  t('DRAFT', 'PROPOSAL_REVIEW', 'submit', { gates: ['manuscript'] }),
  t('DRAFT', 'WITHDRAWN', 'withdraw'),
  t('PROPOSAL_REVIEW', 'CONTRACT', 'decision'),
  t('PROPOSAL_REVIEW', 'REVISION_REQUIRED', 'decision'),
  t('PROPOSAL_REVIEW', 'REJECTED', 'decision'),
  t('PROPOSAL_REVIEW', 'WITHDRAWN', 'withdraw'),
  t('REVISION_REQUIRED', 'PROPOSAL_REVIEW', 'submit', { gates: ['manuscript'] }),
  t('REVISION_REQUIRED', 'WITHDRAWN', 'withdraw'),
  t('CONTRACT', 'REJECTED', 'decision'),
  t('CONTRACT', 'WITHDRAWN', 'withdraw'),
]
const PROPOSAL_DECISIONS = {
  ACCEPT: 'CONTRACT', MINOR_REVISION: 'REVISION_REQUIRED', MAJOR_REVISION: 'REVISION_REQUIRED',
  REJECT: 'REJECTED', DESK_REJECT: 'REJECTED',
} as const
const bookEndStages = (): WorkflowStage[] => [
  stage('INDEXING', 'production', [...PRODUCTION, 'TYPESETTER', 'AUTHOR']),
  stage('FINAL_PROOFS', 'production', [...PRODUCTION, 'PROOF_READER', 'AUTHOR']),
  stage('APPROVED', 'production', PRODUCTION),
  ...closedStages(),
]
const bookEndMoves = (correctionsTo: SubmissionStatus): WorkflowTransition[] => [
  t('INDEXING', 'FINAL_PROOFS', 'advance'),
  t('FINAL_PROOFS', 'APPROVED', 'advance'),
  t('FINAL_PROOFS', correctionsTo, 'advance'),
  t('APPROVED', 'PUBLISHED', 'advance', { minRole: 'EDITOR_IN_CHIEF' }),
]

const book: WorkflowDefinition = {
  key: 'book',
  name: 'Book (monograph)',
  version: '1.0.0',
  publicationTypes: ['BOOK', 'BOOK_SERIES'],
  initial: 'DRAFT',
  stages: [
    ...proposalStages(),
    stage('MANUSCRIPT_DELIVERY', 'editorial', [...EDITORIAL, 'AUTHOR']),
    ...productionStages(),
    ...bookEndStages(),
  ],
  transitions: [
    ...proposalMoves(),
    t('CONTRACT', 'MANUSCRIPT_DELIVERY', 'advance'),
    t('MANUSCRIPT_DELIVERY', 'COPY_EDITING', 'assign-copyeditor'),
    ...productionMoves('INDEXING'),
    ...bookEndMoves('TYPESETTING'),
  ],
  decisions: PROPOSAL_DECISIONS,
  proofOutcomes: { approved: 'INDEXING', changes: 'TYPESETTING' },
}

// A textbook adds a developmental edit (structure, pedagogy, level) before
// copyediting.
const textbook: WorkflowDefinition = {
  ...book,
  key: 'textbook',
  name: 'Textbook',
  stages: [
    ...proposalStages(),
    stage('MANUSCRIPT_DELIVERY', 'editorial', [...EDITORIAL, 'AUTHOR']),
    stage('DEVELOPMENTAL_EDIT', 'editorial', [...EDITORIAL, 'AUTHOR']),
    ...productionStages(),
    ...bookEndStages(),
  ],
  transitions: [
    ...proposalMoves(),
    t('CONTRACT', 'MANUSCRIPT_DELIVERY', 'advance'),
    t('MANUSCRIPT_DELIVERY', 'DEVELOPMENTAL_EDIT', 'advance'),
    t('DEVELOPMENTAL_EDIT', 'COPY_EDITING', 'assign-copyeditor'),
    ...productionMoves('INDEXING'),
    ...bookEndMoves('TYPESETTING'),
  ],
}

// An edited volume: once contracted, its chapters run their own workflow in
// parallel; the volume waits, then joins them at assembly and continues as
// one book from there.
const editedVolume: WorkflowDefinition = {
  key: 'edited-volume',
  name: 'Edited volume',
  version: '1.0.0',
  publicationTypes: ['BOOK', 'BOOK_SERIES'],
  initial: 'DRAFT',
  stages: [
    ...proposalStages(),
    stage('CHAPTERS_IN_PROGRESS', 'editorial', [...EDITORIAL, 'AUTHOR']),
    stage('ASSEMBLY', 'production', [...PRODUCTION, 'TYPESETTER']),
    ...bookEndStages(),
  ],
  transitions: [
    ...proposalMoves(),
    t('CONTRACT', 'CHAPTERS_IN_PROGRESS', 'advance'),
    t('CHAPTERS_IN_PROGRESS', 'ASSEMBLY', 'advance', { gates: ['chapters-ready'] }),
    t('ASSEMBLY', 'INDEXING', 'advance'),
    ...bookEndMoves('ASSEMBLY'),
  ],
  decisions: PROPOSAL_DECISIONS,
  waitsForChildrenAt: 'CHAPTERS_IN_PROGRESS',
  childWorkflow: 'chapter',
}

// A chapter of an edited volume: reviewed and produced on its own up to
// approved first proofs, then ready to join the volume. It is published
// with the volume.
const chapter: WorkflowDefinition = {
  key: 'chapter',
  name: 'Chapter (edited volume)',
  version: '1.0.0',
  publicationTypes: ['BOOK', 'BOOK_SERIES'],
  initial: 'DRAFT',
  stages: [
    stage('DRAFT', 'author', AUTHOR),
    stage('SUBMITTED', 'editorial', EDITORIAL, ['completeness', 'similarity', 'references', 'integrity', 'permissions', 'intake-classify']),
    stage('PEER_REVIEW', 'editorial', [...EDITORIAL, 'PEER_REVIEWER']),
    stage('REVISION_REQUIRED', 'author', AUTHOR),
    stage('REVISED', 'editorial', [...EDITORIAL, 'PEER_REVIEWER'], REVISION_BOTS),
    stage('ACCEPTED', 'production', PRODUCTION),
    ...productionStages(),
    stage('READY_FOR_ASSEMBLY', 'production', PRODUCTION),
    stage('PUBLISHED', 'closed', NOBODY),
    stage('REJECTED', 'closed', NOBODY),
    stage('WITHDRAWN', 'closed', NOBODY),
  ],
  transitions: [
    t('DRAFT', 'SUBMITTED', 'submit', { gates: ['manuscript'] }),
    t('DRAFT', 'WITHDRAWN', 'withdraw'),
    t('SUBMITTED', 'DRAFT', 'reopen'),
    t('SUBMITTED', 'PEER_REVIEW', 'advance'),
    t('SUBMITTED', 'ACCEPTED', 'decision'),
    t('SUBMITTED', 'REVISION_REQUIRED', 'decision'),
    t('SUBMITTED', 'REJECTED', 'decision'),
    t('SUBMITTED', 'WITHDRAWN', 'withdraw'),
    t('PEER_REVIEW', 'REVISION_REQUIRED', 'decision'),
    t('PEER_REVIEW', 'ACCEPTED', 'decision'),
    t('PEER_REVIEW', 'REJECTED', 'decision'),
    t('PEER_REVIEW', 'WITHDRAWN', 'withdraw'),
    t('REVISION_REQUIRED', 'REVISED', 'submit', { gates: ['manuscript'] }),
    t('REVISION_REQUIRED', 'WITHDRAWN', 'withdraw'),
    t('REVISED', 'PEER_REVIEW', 'advance'),
    t('REVISED', 'ACCEPTED', 'decision'),
    t('REVISED', 'REJECTED', 'decision'),
    t('REVISED', 'WITHDRAWN', 'withdraw'),
    t('ACCEPTED', 'COPY_EDITING', 'assign-copyeditor'),
    ...productionMoves('READY_FOR_ASSEMBLY'),
    t('READY_FOR_ASSEMBLY', 'PUBLISHED', 'volume-published'),
  ],
  decisions: JOURNAL_DECISIONS,
  proofOutcomes: { approved: 'READY_FOR_ASSEMBLY', changes: 'TYPESETTING' },
  joinsParentAt: 'READY_FOR_ASSEMBLY',
}

export const WORKFLOWS: Readonly<Record<WorkflowKey, WorkflowDefinition>> = {
  'journal-article': journalArticle,
  'special-issue-article': specialIssueArticle,
  book,
  textbook,
  'edited-volume': editedVolume,
  chapter,
}

// ── Reading a definition ────────────────────────────────

/** The definition an article follows; unknown keys fall back to the
 *  journal flow, which every article followed before X4. */
export function workflowFor(key: string | null | undefined): WorkflowDefinition {
  return (key && (WORKFLOWS as Record<string, WorkflowDefinition>)[key]) || journalArticle
}

/** Workflows an author may choose when starting something in a publication
 *  of this type (chapters are started inside a volume instead). */
export function startableWorkflows(publicationType: string): WorkflowDefinition[] {
  return Object.values(WORKFLOWS).filter(w =>
    (w.publicationTypes as readonly string[]).includes(publicationType) && w.key !== 'chapter' && w.key !== 'special-issue-article')
}

/** Stages at which peer reviewers can be invited. */
export const reviewStages = (def: WorkflowDefinition): SubmissionStatus[] =>
  def.stages.filter(s => s.roles.includes('PEER_REVIEWER')).map(s => s.status)

export const stageOf = (def: WorkflowDefinition, status: string): WorkflowStage | undefined =>
  def.stages.find(s => s.status === status)

export const movesFrom = (def: WorkflowDefinition, from: string, action?: WorkflowAction): WorkflowTransition[] =>
  def.transitions.filter(tr => tr.from === from && (!action || tr.action === action))

export function findMove(def: WorkflowDefinition, from: string, to: string, action?: WorkflowAction): WorkflowTransition | undefined {
  return def.transitions.find(tr => tr.from === from && tr.to === to && (!action || tr.action === action))
}

/** The usual next step by the generic advance (the first advance move
 *  listed from the stage), if there is one. */
export const nextAdvance = (def: WorkflowDefinition, from: string): WorkflowTransition | undefined =>
  def.transitions.find(tr => tr.from === from && tr.action === 'advance')

/** Can an editorial decision be recorded at this stage? */
export const takesDecision = (def: WorkflowDefinition, status: string): boolean =>
  def.transitions.some(tr => tr.from === status && tr.action === 'decision')

/** Any move from → to, whatever action makes it. */
export const canMove = (def: WorkflowDefinition, from: string, to: string): boolean => Boolean(findMove(def, from, to))

/** Statuses reached only by an editorial decision. */
export function decisionOnlyStatuses(def: WorkflowDefinition): SubmissionStatus[] {
  const targets = [...new Set(def.transitions.map(tr => tr.to))]
  return targets.filter(s => def.transitions.filter(tr => tr.to === s).every(tr => tr.action === 'decision'))
}

/** The status → next statuses table (the shape VALID_TRANSITIONS has). */
export function transitionTable(def: WorkflowDefinition): Partial<Record<SubmissionStatus, SubmissionStatus[]>> {
  const table: Partial<Record<SubmissionStatus, SubmissionStatus[]>> = {}
  for (const s of def.stages) table[s.status] = []
  for (const tr of def.transitions) {
    const list = table[tr.from]!
    if (!list.includes(tr.to)) list.push(tr.to)
  }
  return table
}

/** Problems with a definition; empty when it is sound. */
export function definitionProblems(def: WorkflowDefinition, knownStatuses: readonly string[], knownBots: readonly string[]): string[] {
  const p: string[] = []
  const statuses = new Set(def.stages.map(s => s.status))
  if (statuses.size !== def.stages.length) p.push('a stage is listed twice')
  for (const s of def.stages) {
    if (!knownStatuses.includes(s.status)) p.push(`unknown status ${s.status}`)
    for (const b of s.bots) if (!knownBots.includes(b)) p.push(`${s.status}: unknown tool ${b}`)
  }
  if (!statuses.has(def.initial)) p.push(`initial stage ${def.initial} is not a stage`)
  for (const tr of def.transitions) {
    if (!statuses.has(tr.from)) p.push(`move from ${tr.from}, which is not a stage`)
    if (!statuses.has(tr.to)) p.push(`move to ${tr.to}, which is not a stage`)
    if (tr.from === tr.to) p.push(`${tr.from} moves to itself`)
  }
  for (const s of def.stages) {
    const out = def.transitions.some(tr => tr.from === s.status)
    if (s.phase === 'closed' && out) p.push(`closed stage ${s.status} has moves out`)
    if (s.phase !== 'closed' && !out) p.push(`stage ${s.status} is a dead end`)
  }
  const reach = new Set<string>([def.initial])
  for (let grew = true; grew;) {
    grew = false
    for (const tr of def.transitions) if (reach.has(tr.from) && !reach.has(tr.to)) { reach.add(tr.to); grew = true }
  }
  for (const s of statuses) if (!reach.has(s)) p.push(`stage ${s} cannot be reached`)
  for (const [d, to] of Object.entries(def.decisions)) {
    if (to && !def.transitions.some(tr => tr.to === to && tr.action === 'decision')) p.push(`decision ${d} leads to ${to}, which no decision move reaches`)
  }
  if (def.proofOutcomes) {
    for (const to of Object.values(def.proofOutcomes)) {
      if (!findMove(def, 'PROOF_REVIEW', to, 'proof-outcome')) p.push(`proof outcome ${to} has no proof-outcome move`)
    }
  }
  if (def.joinsParentAt && !statuses.has(def.joinsParentAt)) p.push('joinsParentAt is not a stage')
  if (def.waitsForChildrenAt && !statuses.has(def.waitsForChildrenAt)) p.push('waitsForChildrenAt is not a stage')
  return p
}

/** Statuses in a production phase in any workflow. */
export const PRODUCTION_PHASE_STATUSES: SubmissionStatus[] =
  [...new Set(Object.values(WORKFLOWS).flatMap(w => w.stages.filter(s => s.phase === 'production').map(s => s.status)))]
