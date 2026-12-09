// Row-level scoping for users whose access is limited to part of a tenant:
//
//   * vendor staff (User.vendorId)  → only journals assigned to their vendor
//   * GUEST_EDITOR                  → only papers submitted to the special
//                                     issues they guest-edit, never ones they
//                                     wrote or are listed on as co-author
//
// Rather than trusting every procedure to remember an extra filter, these
// users get a Prisma client that ANDs the scope into every query on
// submissions and everything hanging off a submission (and, for vendors,
// journals and issues). Anything out of scope simply doesn't exist for them,
// so lookups come back NOT_FOUND. Everyone else gets the plain client.
import { TRPCError } from '@trpc/server'
import type { PrismaClient, Prisma } from '@pubflow/db'
import type { AuthUser } from '@pubflow/types'

/** Submissions (in a tenant) that list this email as a co-author. */
export async function coAuthoredSubmissionIds(prisma: PrismaClient, tenantId: string, email: string): Promise<string[]> {
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    SELECT id FROM submissions
    WHERE "tenantId" = ${tenantId}
      AND jsonb_typeof("coAuthors") = 'array'
      AND EXISTS (
        SELECT 1 FROM jsonb_array_elements("coAuthors") e
        WHERE lower(trim(e->>'email')) = lower(trim(${email}))
      )`
  return rows.map(r => r.id)
}

export type AccessScope = {
  submission: Prisma.SubmissionWhereInput
  publication: Prisma.PublicationWhereInput | null
}

export async function accessScopeFor(prisma: PrismaClient, user: AuthUser): Promise<AccessScope | null> {
  if (user.vendorId) {
    return {
      submission: { publication: { vendorId: user.vendorId } },
      publication: { vendorId: user.vendorId },
    }
  }
  if (user.role === 'GUEST_EDITOR') {
    const coAuthored = await coAuthoredSubmissionIds(prisma, user.tenantId, user.email)
    return {
      submission: {
        targetIssue: { guestEditors: { some: { userId: user.id } } },
        authorId: { not: user.id },
        ...(coAuthored.length ? { id: { notIn: coAuthored } } : {}),
      },
      publication: null,
    }
  }
  return null
}

// Models whose rows belong to one submission via a `submission` relation.
const VIA_SUBMISSION = new Set([
  'Manuscript', 'Review', 'EditorialDecision', 'ProofReview', 'CopyEdit', 'Asset', 'Output',
  'WorkflowLog', 'AuthorshipConfirmation', 'ArticleNotice',
])
const VIA_PROOF_REVIEW = new Set(['ProofQuery', 'ProofCorrection'])
const FILTERED_OPS = new Set([
  'findUnique', 'findUniqueOrThrow', 'findFirst', 'findFirstOrThrow', 'findMany', 'count',
  'aggregate', 'groupBy', 'update', 'updateMany', 'delete', 'deleteMany', 'upsert',
])

function extraWhere(model: string, scope: AccessScope): object | null {
  if (model === 'Submission') return scope.submission
  if (VIA_SUBMISSION.has(model)) return { submission: scope.submission }
  if (VIA_PROOF_REVIEW.has(model)) return { proofReview: { submission: scope.submission } }
  if (model === 'Publication') return scope.publication
  if (model === 'Issue') return scope.publication ? { publication: scope.publication } : null
  return null
}

export function scopedPrisma(prisma: PrismaClient, scope: AccessScope): PrismaClient {
  return prisma.$extends({
    query: {
      $allModels: {
        async $allOperations({ model, operation, args, query }) {
          const extra = FILTERED_OPS.has(operation) ? extraWhere(model, scope) : null
          if (!extra) return query(args)
          const a = args as { where?: Record<string, unknown> }
          const where = a.where ?? {}
          const and = where.AND === undefined ? [] : Array.isArray(where.AND) ? where.AND : [where.AND]
          // Unique fields stay at the top level (extended whereUnique), so
          // findUnique/update/delete keep working.
          return query({ ...a, where: { ...where, AND: [...and, extra] } } as typeof args)
        },
      },
    },
  }) as unknown as PrismaClient
}

/** The client a request should use. */
export async function prismaFor(prisma: PrismaClient, user: AuthUser | null): Promise<PrismaClient> {
  if (!user) return prisma
  const scope = await accessScopeFor(prisma, user)
  return scope ? scopedPrisma(prisma, scope) : prisma
}

/** A vendor's staff member may only be given work on the vendor's journals. */
export async function assertAssignable(
  prisma: PrismaClient, assignee: { vendorId: string | null }, publicationId: string,
  actorVendorId?: string | null,
): Promise<void> {
  // A vendor's project manager assigns only their own vendor's people.
  if (actorVendorId && assignee.vendorId !== actorVendorId) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'You can only assign people from your own vendor.' })
  }
  if (!assignee.vendorId) return
  const pub = await prisma.publication.findUnique({ where: { id: publicationId }, select: { vendorId: true } })
  if (pub?.vendorId !== assignee.vendorId) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'That person works for a vendor that doesn’t handle this journal.' })
  }
}
