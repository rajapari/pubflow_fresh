// Content masters (X1): every article is kept as JATS 1.3 and every book as
// BITS 2.1. A chapter or entry of an edited book is a BITS fragment, and its
// book is assembled from them. Word, ODT, LaTeX and Markdown are inputs;
// PDF, EPUB and HTML are generated from the master and never edited.
import { workflowFor, type WorkflowKey } from './workflows.js'

/** jats: an article. book: a book written as one text. part: a chapter or
 *  entry of an edited book. assembled: a book made from its parts. */
export type MasterKind = 'jats' | 'book' | 'part' | 'assembled'

export function masterKindFor(workflowKey: string): MasterKind | null {
  switch (workflowKey as WorkflowKey) {
    case 'journal-article':
    case 'special-issue-article': return 'jats'
    case 'book':
    case 'textbook':
    case 'trade-fiction':
    case 'trade-nonfiction': return 'book'
    case 'chapter':
    case 'reference-entry': return 'part'
    case 'edited-volume':
    case 'reference-work': return 'assembled'
    // A set has no text of its own: each volume has its master.
    default: return null
  }
}

/** The database's kind for a master of this workflow. */
export const masterFormat = (kind: MasterKind): 'JATS' | 'BITS' => kind === 'jats' ? 'JATS' : 'BITS'

export const MASTER_KIND_LABELS: Record<MasterKind, string> = {
  jats: 'JATS 1.3 article',
  book: 'BITS 2.1 book',
  part: 'BITS 2.1 book part',
  assembled: 'BITS 2.1 book, assembled from its parts',
}

/** The part type written into BITS for a chapter or entry. */
export const partTypeFor = (workflowKey: string): 'chapter' | 'entry' =>
  workflowKey === 'reference-entry' ? 'entry' : 'chapter'

/** Generated from a fresh master without anyone asking. */
export const MASTER_OUTPUTS = ['PDF_WEB', 'EPUB', 'HTML'] as const
export const MASTER_OUTPUT_FORMATS = ['PDF_WEB', 'PDF_PRINT', 'EPUB', 'HTML', 'JATS_XML'] as const
export type MasterOutputFormat = typeof MASTER_OUTPUT_FORMATS[number]

/** Files that can be sent back as an edit of the master. */
export const MASTER_EDIT_FORMATS = ['docx', 'odt', 'xml'] as const
export type MasterEditFormat = typeof MASTER_EDIT_FORMATS[number]

/** Whether a stage of this workflow is where masters are built and edited. */
export function mastersOpenAt(workflowKey: string, status: string): boolean {
  const stage = workflowFor(workflowKey).stages.find(s => s.status === status)
  return !!stage && stage.phase === 'production' && status !== 'ACCEPTED' && status !== 'COPY_EDITING'
}
