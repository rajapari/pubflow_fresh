// What a person may do with each file of a work now (W19): the permission
// matrix (packages/types/src/permissions.ts) applied to their role, the
// work's stage and whether it is their own. One place, for
// permissions.forSubmission and the workspace shell (W1).
import type { PrismaClient } from '@pubflow/db'
import {
  FILE_KINDS, ROLE_RULES, fileAccess, flowOf, isBookRole, rowsFor, type AuthUser,
  type Access, type FileKind, type Flow, type StageRow,
} from '@pubflow/types'
import { canAccessManuscript, canCoAuthorEdit, coAuthorAccess } from './submission-access.js'

// Files about the work rather than its text: seeing the work is enough.
const WORK_FILES: readonly FileKind[] = ['cover', 'metadata']

export type WorkAccess = { flow: Flow; rows: readonly StageRow[]; own: boolean; files: Record<FileKind, Access> }

/** `sub` was found through the caller's scoped client: they can see it. */
export async function workAccess(
  prisma: PrismaClient, user: AuthUser,
  sub: { id: string; authorId: string; status: string; workflowKey: string | null },
): Promise<WorkAccess> {
  // Opening the work's files, and seeing the work at all: a cover designer
  // or royalties manager (X5) sees their book but not its manuscript; a
  // co-author with view access sees the paper.
  const opensFiles = (await canAccessManuscript(prisma, user, sub)) || Boolean(await coAuthorAccess(prisma, user, sub.id))
  // A marketing manager sees a published work's details, which are public
  // anyway: they draft its blurb and biographies (the matrix's marketing
  // row), never its text or anything before publication.
  const seesWork = opensFiles || (isBookRole(user.role) && !ROLE_RULES[user.role].manuscripts)
    || (user.role === 'MARKETING_MANAGER' && sub.status === 'PUBLISHED')
  const own = sub.authorId === user.id || (await canCoAuthorEdit(prisma, user, sub)) || user.role === 'CHAPTER_AUTHOR'
  const ask = { role: user.role, status: sub.status, workflowKey: sub.workflowKey, own }
  const files = Object.fromEntries(FILE_KINDS.map(file => [file,
    fileAccess({ ...ask, file, canSee: WORK_FILES.includes(file) ? seesWork : opensFiles })])) as Record<FileKind, Access>
  // Reviewers comment in the review workspace (W16), not in the file.
  if (user.role === 'PEER_REVIEWER' && files.manuscript !== 'none') files.manuscript = 'read'
  return { flow: flowOf(sub.workflowKey), rows: rowsFor(sub.status, sub.workflowKey), own, files }
}
