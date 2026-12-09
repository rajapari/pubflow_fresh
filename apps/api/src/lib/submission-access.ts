import type { PrismaClient } from '@pubflow/db'
import { NO_SUBMISSION_LIST_ROLES, type AuthUser } from '@pubflow/types'
import { coAuthoredSubmissionIds } from './access-scope.js'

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
