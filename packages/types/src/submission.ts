import { z } from 'zod'
import { OptionalOrcidSchema } from './orcid.js'
import { WORKFLOWS, WORKFLOW_KEYS, transitionTable } from './workflows.js'

export const SubmissionStatusSchema = z.enum([
  'DRAFT','SUBMITTED','DESK_REVIEW','PEER_REVIEW','REVISION_REQUIRED',
  'REVISED','ACCEPTED','COPY_EDITING','ARTWORK_PROCESSING','TYPESETTING',
  'PROOF_REVIEW','APPROVED','PUBLISHED','REJECTED','WITHDRAWN',
  // Books and edited volumes (X4); see workflows.ts.
  'PROPOSAL_REVIEW','CONTRACT','MANUSCRIPT_DELIVERY','DEVELOPMENTAL_EDIT',
  'CHAPTERS_IN_PROGRESS','READY_FOR_ASSEMBLY','ASSEMBLY','INDEXING','FINAL_PROOFS',
  // Trade books, reference works, multi-volume sets.
  'STRUCTURAL_EDIT','LINE_EDIT','SENSITIVITY_READ','FACT_CHECK','LEGAL_READ',
  'ENTRIES_IN_PROGRESS','VOLUMES_IN_PROGRESS',
])
export type SubmissionStatus = z.infer<typeof SubmissionStatusSchema>

/** The journal-article flow as a status → next statuses table. Derived from
 *  the journal definition in workflows.ts; statuses that flow doesn't use
 *  have no moves. Other workflows: use workflowFor(key) and canMove. */
export const VALID_TRANSITIONS: Record<SubmissionStatus, SubmissionStatus[]> = Object.fromEntries(
  SubmissionStatusSchema.options.map(s => [s, transitionTable(WORKFLOWS['journal-article'])[s] ?? []]),
) as Record<SubmissionStatus, SubmissionStatus[]>

/** A move in the journal-article flow. */
export function isValidTransition(from: SubmissionStatus, to: SubmissionStatus): boolean {
  return VALID_TRANSITIONS[from]?.includes(to) ?? false
}

export const CreateSubmissionSchema = z.object({
  publicationId: z.string().uuid(),
  title: z.string().min(10, 'Title must be at least 10 characters').max(500),
  abstract: z.string().min(50, 'Abstract must be at least 50 characters').max(5000).optional(),
  keywords: z.array(z.string().min(2).max(50)).min(1).max(10),
  coAuthors: z.array(z.object({
    name: z.string(),
    email: z.string().email(),
    affiliation: z.string().optional(),
    orcid: OptionalOrcidSchema,
  })).default([]),
  // Optional: an open special issue of the same journal.
  targetIssueId: z.string().uuid().optional(),
  // Books: which workflow (book, textbook or edited-volume; default book).
  // Journals choose for themselves.
  workflowKey: z.enum(WORKFLOW_KEYS).optional(),
  // A chapter: the edited volume it belongs to.
  parentId: z.string().uuid().optional(),
})
export type CreateSubmission = z.infer<typeof CreateSubmissionSchema>

export const EditorialDecisionSchema = z.object({
  decision: z.enum(['ACCEPT','MINOR_REVISION','MAJOR_REVISION','REJECT','DESK_REJECT']),
  notes: z.string().optional(),
})
export type EditorialDecision = z.infer<typeof EditorialDecisionSchema>

export const UpdateSubmissionSchema = z.object({
  title: z.string().min(10).max(500).optional(),
  abstract: z.string().min(50).max(5000).optional(),
  keywords: z.array(z.string().min(2).max(50)).min(1).max(10).optional(),
  coAuthors: z.array(z.object({
    name: z.string(),
    email: z.string().email(),
    affiliation: z.string().optional(),
    orcid: OptionalOrcidSchema,
  })).optional(),
})
export type UpdateSubmission = z.infer<typeof UpdateSubmissionSchema>

export const ManuscriptUploadSchema = z.object({
  submissionId: z.string().uuid(),
  filename: z.string().min(1).max(255),
  mimeType: z.string().regex(/^application\/|^text\/|^image\//),
  size: z.number().min(1).max(500 * 1024 * 1024),
})
export type ManuscriptUpload = z.infer<typeof ManuscriptUploadSchema>
