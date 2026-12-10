import type { PrismaClient } from '@pubflow/db'
import { NO_SUBMISSION_LIST_ROLES, type AuthUser } from '@pubflow/types'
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
  if (!['AUTHOR', 'CO_AUTHOR'].includes(user.role)) return null
  const grant = await prisma.coAuthorAccess.findUnique({
    where: { submissionId_email: { submissionId, email: user.email.trim().toLowerCase() } },
  })
  if (!grant) return null
  const ids = await coAuthoredSubmissionIds(prisma, user.tenantId, user.email)
  return ids.includes(submissionId) ? grant.level : null
}

/** Statuses in which the author's side may change the manuscript. */
export const AUTHOR_EDIT_STATUSES: readonly string[] = ['DRAFT', 'REVISION_REQUIRED', 'REVISED']

/** May this co-author change the manuscript right now? */
export async function canCoAuthorEdit(
  prisma: PrismaClient, user: AuthUser, sub: { id: string; status: string },
): Promise<boolean> {
  return AUTHOR_EDIT_STATUSES.includes(sub.status) && (await coAuthorAccess(prisma, user, sub.id)) === 'EDIT'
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
  // Listed co-authors may read the paper they're confirming authorship of.
  if (['AUTHOR', 'CO_AUTHOR'].includes(user.role)) {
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
