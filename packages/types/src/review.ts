import { z } from 'zod'

export const ReviewStatusSchema = z.enum([
  'INVITED', 'ACCEPTED', 'DECLINED', 'IN_PROGRESS', 'SUBMITTED', 'OVERDUE', 'CANCELLED',
])
export type ReviewStatus = z.infer<typeof ReviewStatusSchema>

export const ReviewRecommendationSchema = z.enum([
  'ACCEPT', 'MINOR_REVISION', 'MAJOR_REVISION', 'REJECT',
])
export type ReviewRecommendation = z.infer<typeof ReviewRecommendationSchema>

export const AssignReviewerSchema = z.object({
  submissionId: z.string().uuid(),
  reviewerId: z.string().uuid(),
  // tRPC's default (non-superjson) transformer sends Dates as plain JSON, so
  // they arrive here as ISO strings, not Date instances — z.date() rejected
  // every one with "Expected date, received string". coerce.date() accepts
  // both, so this also still takes a real Date if a caller ever sends one.
  dueAt: z.coerce.date().optional(),
  // Set after the editor confirms a shared-institution warning.
  acknowledgeConflict: z.boolean().optional(),
})
export type AssignReviewer = z.infer<typeof AssignReviewerSchema>

export const SubmitReviewSchema = z.object({
  reviewId: z.string().uuid(),
  recommendation: ReviewRecommendationSchema,
  comments: z.string().min(10).max(10000),
  confidentialNotes: z.string().max(5000).optional(),
})
export type SubmitReview = z.infer<typeof SubmitReviewSchema>

export const AcceptReviewSchema = z.object({
  reviewId: z.string().uuid(),
})
export type AcceptReview = z.infer<typeof AcceptReviewSchema>

export const DeclineReviewSchema = z.object({
  reviewId: z.string().uuid(),
  /** Optional: shown to the editors, never to the author. */
  reason: z.string().trim().max(2000).optional(),
})
export type DeclineReview = z.infer<typeof DeclineReviewSchema>
