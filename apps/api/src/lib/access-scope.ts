// Row-level scoping for users whose access is limited to part of a tenant:
//
//   * vendor staff (User.vendorId)  → only papers in production, in journals
//                                     assigned to their vendor; no reviews,
//                                     decisions or editorial/APC reports
//   * GUEST_EDITOR                  → only papers submitted to the special
//                                     issues they guest-edit, never ones they
//                                     wrote or are listed on as co-author
//   * book and publisher roles (X5) → only what they are assigned to (a
//                                     publisher, a series, a book and its
//                                     chapters, a chapter), at the stages
//                                     their rule allows (book-roles.ts)
//
// Rather than trusting every procedure to remember an extra filter, these
// users get a Prisma client that ANDs the scope into every query on
// submissions and everything hanging off a submission (and, for vendors,
// journals and issues). Anything out of scope simply doesn't exist for them,
// so lookups come back NOT_FOUND. Everyone else gets the plain client.
import { TRPCError } from '@trpc/server'
import type { PrismaClient, Prisma } from '@pubflow/db'
import { BOOK_WORKFLOW_KEYS, PRODUCTION_STATUSES, ROLE_RULES, isBookRole, type AuthUser } from '@pubflow/types'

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
  /** Vendor staff: hide everything from the editorial side of a paper. */
  productionOnly?: boolean
}

/** Production roles, in-house or at a vendor: their work starts once a
 *  paper is accepted (DEF-23: in-house ones used to read the whole tenant,
 *  drafts and papers under review included). */
export const PRODUCTION_STAFF_ROLES: readonly string[] = ['COPY_EDITOR', 'ARTWORK_EDITOR', 'TYPESETTER', 'PROOF_READER']

/** Copy editors and proofreaders are given each paper (a copyedit, a proof
 *  round), so they see the papers they were given. Artwork editors and
 *  typesetters pick up any paper at their stage until per-stage routing
 *  (L9) assigns them. */
function assignedTo(user: AuthUser): Prisma.SubmissionWhereInput | null {
  if (user.role === 'COPY_EDITOR') return { copyEdits: { some: { editorId: user.id } } }
  if (user.role === 'PROOF_READER') return { proofReviews: { some: { reviewerId: user.id } } }
  return null
}

export async function accessScopeFor(prisma: PrismaClient, user: AuthUser): Promise<AccessScope | null> {
  const assigned = assignedTo(user)
  if (user.vendorId) {
    return {
      submission: {
        publication: { vendorId: user.vendorId },
        status: { in: [...PRODUCTION_STATUSES] },
        ...(assigned ? { AND: [assigned] } : {}),
      },
      publication: { vendorId: user.vendorId },
      productionOnly: true,
    }
  }
  if (PRODUCTION_STAFF_ROLES.includes(user.role)) {
    return {
      submission: { status: { in: [...PRODUCTION_STATUSES] }, ...(assigned ? { AND: [assigned] } : {}) },
      publication: null,
      productionOnly: true,
    }
  }
  if (isBookRole(user.role)) return bookRoleScope(prisma, user)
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

/** The works a book or publisher-level role reaches: those of the
 *  publishers, series (publications) and books or chapters it is assigned
 *  to, a book's chapters included, at the stages its rule allows. No
 *  assignment, nothing. */
async function bookRoleScope(prisma: PrismaClient, user: AuthUser): Promise<AccessScope> {
  const rule = ROLE_RULES[user.role as keyof typeof ROLE_RULES]
  const rows = await prisma.roleAssignment.findMany({
    where: { userId: user.id, tenantId: user.tenantId },
    select: { publisherId: true, publicationId: true, submissionId: true },
  })
  const ids = (k: 'publisherId' | 'publicationId' | 'submissionId') => rows.map(r => r[k]).filter((x): x is string => !!x)
  const publishers = ids('publisherId'), publications = ids('publicationId'), works = ids('submissionId')
  const reach: Prisma.SubmissionWhereInput[] = []
  if (publishers.length) reach.push({ publication: { publisherId: { in: publishers } } })
  if (publications.length) reach.push({ publicationId: { in: publications } })
  if (works.length) reach.push({ id: { in: works } }, { parentId: { in: works } })
  // A chapter author is also the author of the chapters they started.
  if (user.role === 'CHAPTER_AUTHOR') reach.push({ authorId: user.id })
  const submission: Prisma.SubmissionWhereInput = {
    OR: reach.length ? reach : [{ id: { in: [] } }],
    ...(rule.works === 'books' ? { workflowKey: { in: [...BOOK_WORKFLOW_KEYS] } } : {}),
    ...(rule.stages !== 'all' ? { status: { in: [...rule.stages] as never } } : {}),
  }
  const pubReach: Prisma.PublicationWhereInput[] = []
  if (publishers.length) pubReach.push({ publisherId: { in: publishers } })
  if (publications.length) pubReach.push({ id: { in: publications } })
  if (works.length) pubReach.push({ submissions: { some: { OR: [{ id: { in: works } }, { parentId: { in: works } }] } } })
  return {
    submission,
    publication: { OR: pubReach.length ? pubReach : [{ id: { in: [] } }] },
    productionOnly: rule.productionOnly,
  }
}

// Models whose rows belong to one submission via a `submission` relation.
const VIA_SUBMISSION = new Set([
  'Manuscript', 'Review', 'EditorialDecision', 'ProofReview', 'CopyEdit', 'Asset', 'Output',
  'WorkflowLog', 'AuthorshipConfirmation', 'ArticleNotice', 'AuthorQuery',
])
// Editorial-side records a vendor never gets, even for papers in production.
const EDITORIAL_ONLY = new Set(['Review', 'EditorialDecision', 'AuthorshipConfirmation', 'ArticleNotice'])
const VIA_PROOF_REVIEW = new Set(['ProofQuery', 'ProofCorrection'])
const FILTERED_OPS = new Set([
  'findUnique', 'findUniqueOrThrow', 'findFirst', 'findFirstOrThrow', 'findMany', 'count',
  'aggregate', 'groupBy', 'update', 'updateMany', 'delete', 'deleteMany', 'upsert',
])

function extraWhere(model: string, scope: AccessScope): object | null {
  if (scope.productionOnly && EDITORIAL_ONLY.has(model)) return { id: { in: [] } }
  if (model === 'Submission') return scope.submission
  if (VIA_SUBMISSION.has(model)) return { submission: scope.submission }
  if (VIA_PROOF_REVIEW.has(model)) return { proofReview: { submission: scope.submission } }
  if (model === 'Publication') return scope.publication
  if (model === 'Issue') return scope.publication ? { publication: scope.publication } : null
  return null
}

// ── Vendor redaction ─────────────────────────────────────
// The filters above only reach the model a query starts from, not relations
// it includes or the columns of a row. So for vendors every result is also
// stripped of editorial data, whichever query produced it.
const HIDDEN_LISTS = new Set(['reviews', 'assignedReviews', 'decisions', 'authorshipConfirmations', 'notices'])
const HIDDEN_FIELDS = new Set([
  'screeningReport', 'similarityReport', 'referenceReport', 'integrityReport', 'qualityReport', 'extractedMetadata', 'rebuttalReport', 'complianceReport', 'dataAvailabilityReport',
  'licenseReport', 'apcReport', 'apcWaivedAt', 'apcWaiverReason', 'apcWaivedById', 'apcWaivedBy',
  'promoKit', 'archivalReport', 'anonymizedKey', 'anonymization',
  // OBS-49: it often quotes the reviews, which these roles don't see.
  'responseToReviewers',
])
// Bots also log editorial reports against whatever status the paper is in.
const PRODUCTION_BOT_NOTE = /^(Style bot|Correction bot|LaTeX|Pandoc|Scribus|Preflight|JATS|EPUB|XML)/i

type LogRow = { fromStatus?: string | null; toStatus?: string; performedBy?: string | null; note?: string | null }
/** A history entry about production work (not screening, decisions, APC…). */
function isProductionLog(l: LogRow): boolean {
  const production = (st: string) => (PRODUCTION_STATUSES as readonly string[]).includes(st)
  if (!l.toStatus || !production(l.toStatus) || l.toStatus === 'ACCEPTED') return false
  if (l.fromStatus && !production(l.fromStatus)) return false
  if (l.performedBy === 'SYSTEM') return PRODUCTION_BOT_NOTE.test(l.note ?? '')
  // Same-status entries are side notes (co-author replies, integrity notices).
  return l.fromStatus !== l.toStatus && !/^Blind-review/i.test(l.note ?? '')
}
const productionLogs = (rows: LogRow[]) => rows.filter(isProductionLog).map(l => ({ ...l, metadata: null }))

function redactForVendor(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactForVendor)
  if (!value || typeof value !== 'object' || value instanceof Date || Buffer.isBuffer(value)) return value
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value)) {
    if (HIDDEN_FIELDS.has(k)) out[k] = null
    else if (HIDDEN_LISTS.has(k)) out[k] = Array.isArray(v) ? [] : typeof v === 'number' ? 0 : null
    else if (k === 'workflowLogs' && Array.isArray(v)) out[k] = productionLogs(v as LogRow[])
    else out[k] = redactForVendor(v)
  }
  return out
}

function redactResult(model: string, operation: string, result: unknown): unknown {
  if (model === 'WorkflowLog' && operation === 'findMany') return productionLogs(result as LogRow[])
  return redactForVendor(result)
}

export function scopedPrisma(prisma: PrismaClient, scope: AccessScope): PrismaClient {
  return prisma.$extends({
    query: {
      $allModels: {
        async $allOperations({ model, operation, args, query }) {
          const run = async (a: typeof args) => {
            const result = await query(a)
            return (scope.productionOnly ? redactResult(model, operation, result) : result) as typeof result
          }
          const extra = FILTERED_OPS.has(operation) ? extraWhere(model, scope) : null
          if (!extra) return run(args)
          const a = args as { where?: Record<string, unknown> }
          const where = a.where ?? {}
          const and = where.AND === undefined ? [] : Array.isArray(where.AND) ? where.AND : [where.AND]
          // Unique fields stay at the top level (extended whereUnique), so
          // findUnique/update/delete keep working.
          return run({ ...a, where: { ...where, AND: [...and, extra] } } as typeof args)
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
