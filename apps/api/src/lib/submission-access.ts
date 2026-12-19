import { TRPCError } from '@trpc/server'
import type { PrismaClient } from '@pubflow/db'
import {
  NO_SUBMISSION_LIST_ROLES, ROLE_RULES, UPLOAD_RIGHTS, authorWritesAt, isAuthorRole, isBookRole, mayUploadVersion,
  workflowFor, type AuthUser,
} from '@pubflow/types'
import { coAuthoredSubmissionIds } from './access-scope.js'

export type CoAuthorLevel = 'VIEW' | 'EDIT'

/**
 * Access the corresponding author gave this user as a co-author, if any.
 * Counts only while the paper still lists their email. Other roles get null:
 * staff and reviewers have their own rules, which a grant must not widen.
 */
export async function coAuthorAccess(
  prisma: PrismaClient, user: Pick<AuthUser, 'role' | 'email' | 'tenantId'>, submissionId: string,
): Promise<CoAuthorLevel | null> {
  if (!['AUTHOR', 'CO_AUTHOR', 'CHAPTER_AUTHOR'].includes(user.role)) return null
  const grant = await prisma.coAuthorAccess.findUnique({
    where: { submissionId_email: { submissionId, email: user.email.trim().toLowerCase() } },
  })
  if (!grant) return null
  const ids = await coAuthoredSubmissionIds(prisma, user.tenantId, user.email)
  return ids.includes(submissionId) ? grant.level : null
}

/**
 * Did this user write the paper (as submitting author or listed co-author)?
 * Then they are an author here whatever their job: an editor must not learn
 * who reviews their own paper.
 */
export async function isOwnPaper(
  prisma: PrismaClient, user: Pick<AuthUser, 'id' | 'email' | 'tenantId'>, sub: { id: string; authorId: string },
): Promise<boolean> {
  return sub.authorId === user.id || (await coAuthoredSubmissionIds(prisma, user.tenantId, user.email)).includes(sub.id)
}

export async function assertNotOwnPaper(
  prisma: PrismaClient, user: Pick<AuthUser, 'id' | 'email' | 'tenantId'>, sub: { id: string; authorId: string },
): Promise<void> {
  if (await isOwnPaper(prisma, user, sub))
    throw new TRPCError({ code: 'FORBIDDEN', message: "You are an author of this paper, so another editor has to handle its review." })
}

/** Finished reviews as the paper's authors may see them: not who wrote
 *  them, nor anything meant for the editor. */
export function reviewsForAuthor<T extends { status: string }>(reviews: T[], submissionStatus: string) {
  // Mid-round (a journal's peer review, a book proposal's review): nothing yet.
  if (submissionStatus === 'PEER_REVIEW' || submissionStatus === 'PROPOSAL_REVIEW') return []
  return reviews.filter(r => r.status === 'SUBMITTED')
    .map(r => ({ ...r, reviewerId: null, reviewer: null, confidentialNotes: null, qualityReport: null, declineReason: null }))
}

/** May the author's side change the manuscript at this stage? Each
 *  workflow says (X4): a journal article's draft and revision, a book's
 *  manuscript delivery and editing rounds, a volume editor's front matter. */
export const authorMayWrite = (sub: { status: string; workflowKey?: string | null }): boolean =>
  authorWritesAt(workflowFor(sub.workflowKey), sub.status)

/** May this co-author change the manuscript right now? */
export async function canCoAuthorEdit(
  prisma: PrismaClient, user: AuthUser, sub: { id: string; status: string; workflowKey?: string | null },
): Promise<boolean> {
  return authorMayWrite(sub) && (await coAuthorAccess(prisma, user, sub.id)) === 'EDIT'
}

/**
 * Can this user view a submission's manuscript (editor URL, WOPI file
 * endpoints, downloads)? Tenant match is a precondition the caller must
 * check separately — this only decides role/ownership within the tenant.
 *
 * - The author always can.
 * - Production/editorial staff always can (they need to see the manuscript
 *   at the stage they're working it).
 * - A PEER_REVIEWER can only see submissions they are actually assigned to
 *   review — blind review confidentiality.
 * - Another author (or a CO_AUTHOR) only if listed as a co-author — this
 *   used to fall through to "staff" and let any author read any manuscript.
 * - READER, finance, marketing and board roles never get pre-publication access.
 */
export async function canAccessManuscript(
  prisma: PrismaClient,
  user: AuthUser,
  submission: { id: string; authorId: string },
): Promise<boolean> {
  if (submission.authorId === user.id) return true
  // Book and publisher roles (X5) reach only their assigned works (the
  // scoped client found this one); some never open manuscripts.
  if (isBookRole(user.role)) return ROLE_RULES[user.role].manuscripts
  // Listed co-authors may read the paper they're confirming authorship of.
  if (isAuthorRole(user.role)) {
    const ids = await coAuthoredSubmissionIds(prisma, user.tenantId, user.email)
    return ids.includes(submission.id)
  }
  // Non-editorial roles never get pre-publication manuscripts.
  if ((NO_SUBMISSION_LIST_ROLES as readonly string[]).includes(user.role)) return false
  if (user.role === 'PEER_REVIEWER') {
    const assigned = await prisma.review.findFirst({
      where: { submissionId: submission.id, reviewerId: user.id },
      select: { id: true },
    })
    return Boolean(assigned)
  }
  // Every other role (editors, copy editor, artwork editor, typesetter,
  // proof reader, super admin) is tenant staff with legitimate access.
  return true
}

/**
 * May this user upload a new manuscript version now? The rights per role
 * are listed once, in UPLOAD_RIGHTS (book-roles.ts); this adds who the
 * user is: the submitting author for their own work, a co-author with
 * edit access, staff, or a book role within its assignments (the scoped
 * client only finds assigned works).
 */
export async function mayUploadManuscript(
  prisma: PrismaClient, user: AuthUser, sub: { id: string; authorId: string; status: string; workflowKey?: string | null },
): Promise<boolean> {
  if (sub.authorId === user.id) return true
  if (isBookRole(user.role)) return mayUploadVersion(user.role, sub.status, authorMayWrite(sub))
  if (!isAuthorRole(user.role) && UPLOAD_RIGHTS[user.role].newVersion === 'any') return true
  return canCoAuthorEdit(prisma, user, sub)
}
