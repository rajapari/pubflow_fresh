import { z } from 'zod'
import { OptionalOrcidSchema } from './orcid.js'

export const SubmissionStatusSchema = z.enum([
  'DRAFT','SUBMITTED','DESK_REVIEW','PEER_REVIEW','REVISION_REQUIRED',
  'REVISED','ACCEPTED','COPY_EDITING','ARTWORK_PROCESSING','TYPESETTING',
  'PROOF_REVIEW','APPROVED','PUBLISHED','REJECTED','WITHDRAWN',
])
export type SubmissionStatus = z.infer<typeof SubmissionStatusSchema>

export const VALID_TRANSITIONS: Record<SubmissionStatus, SubmissionStatus[]> = {
  DRAFT:              ['SUBMITTED','WITHDRAWN'],
  // DRAFT: author may reopen a submission for revision until editorial review begins
  SUBMITTED:          ['DRAFT','DESK_REVIEW','REJECTED','WITHDRAWN'],
  // An author may withdraw at any point before acceptance (submission.withdraw).
  // After acceptance the paper is in production and withdrawal is a
  // retraction-style editorial matter, not a workflow step.
  DESK_REVIEW:        ['PEER_REVIEW','REVISION_REQUIRED','REJECTED','WITHDRAWN'],
  PEER_REVIEW:        ['REVISION_REQUIRED','ACCEPTED','REJECTED','WITHDRAWN'],
  REVISION_REQUIRED:  ['REVISED','WITHDRAWN'],
  REVISED:            ['PEER_REVIEW','ACCEPTED','REJECTED','WITHDRAWN'],
  ACCEPTED:           ['COPY_EDITING'],
  COPY_EDITING:       ['ARTWORK_PROCESSING'],
  ARTWORK_PROCESSING: ['TYPESETTING'],
  TYPESETTING:        ['PROOF_REVIEW'],
  PROOF_REVIEW:       ['APPROVED','TYPESETTING'],
  APPROVED:           ['PUBLISHED'],
  PUBLISHED:          [],
  REJECTED:           [],
  WITHDRAWN:          [],
}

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
