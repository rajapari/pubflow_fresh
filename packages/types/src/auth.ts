import { z } from 'zod'

export const UserRoleSchema = z.enum([
  'SUPER_ADMIN','EDITOR_IN_CHIEF','SECTION_EDITOR','COPY_EDITOR',
  'ARTWORK_EDITOR','TYPESETTER','PROOF_READER','PEER_REVIEWER','AUTHOR','READER',
  'PRODUCTION_EDITOR',
  'MANAGING_EDITOR', 'GUEST_EDITOR', 'VENDOR_MANAGER', 'RESEARCH_INTEGRITY_OFFICER',
  'CO_AUTHOR', 'FINANCE_MANAGER', 'MARKETING_MANAGER', 'BOARD_MEMBER',
  // Books and the publisher level (X5), each limited to what it is
  // assigned to: see book-roles.ts.
  'PUBLISHER_MANAGER', 'ACQUISITIONS_EDITOR', 'SERIES_EDITOR', 'VOLUME_EDITOR', 'CHAPTER_AUTHOR',
  'PROJECT_EDITOR', 'INDEXER', 'COVER_DESIGNER', 'RIGHTS_PERMISSIONS_MANAGER', 'ROYALTIES_MANAGER',
])
export type UserRole = z.infer<typeof UserRoleSchema>

export const PlanSchema = z.enum(['STARTER', 'PROFESSIONAL', 'ENTERPRISE'])
export type Plan = z.infer<typeof PlanSchema>

export const AuthUserSchema = z.object({
  id: z.string().uuid(),
  tenantId: z.string().uuid(),
  keycloakId: z.string(),
  email: z.string().email(),
  firstName: z.string().nullable(),
  lastName: z.string().nullable(),
  orcid: z.string().nullable(),
  role: UserRoleSchema,
  // Vendor staff only see the vendor's journals (scoped database client).
  vendorId: z.string().uuid().nullable().optional(),
})
export type AuthUser = z.infer<typeof AuthUserSchema>

// Rank checks ("section editor or above", editorProcedure) guard peer review
// and the editorial office. MANAGING_EDITOR shares the section editor's
// rank: screening, reviewer assignment and chasing, never decisions (those
// need EDITOR_IN_CHIEF). Every other new role ranks below 60 on purpose and
// gets its powers only from the explicit groups below — GUEST_EDITOR in
// particular, whose editorial access is limited to their special issues.
export const ROLE_HIERARCHY: Record<UserRole, number> = {
  SUPER_ADMIN: 100, EDITOR_IN_CHIEF: 80, SECTION_EDITOR: 60, MANAGING_EDITOR: 60,
  PRODUCTION_EDITOR: 55, VENDOR_MANAGER: 52,
  COPY_EDITOR: 50, ARTWORK_EDITOR: 50, TYPESETTER: 50, GUEST_EDITOR: 45,
  RESEARCH_INTEGRITY_OFFICER: 42, PROOF_READER: 40,
  FINANCE_MANAGER: 35, MARKETING_MANAGER: 35, PEER_REVIEWER: 30, BOARD_MEMBER: 25,
  AUTHOR: 20, CO_AUTHOR: 15, READER: 10,
  // X5: all below the section editor, so none passes a rank check; their
  // powers come from the groups below and their assignments.
  PUBLISHER_MANAGER: 58, PROJECT_EDITOR: 54, ACQUISITIONS_EDITOR: 46, VOLUME_EDITOR: 45,
  INDEXER: 40, COVER_DESIGNER: 40, RIGHTS_PERMISSIONS_MANAGER: 38, ROYALTIES_MANAGER: 35,
  SERIES_EDITOR: 30, CHAPTER_AUTHOR: 20,
}

export function hasMinRole(userRole: UserRole, requiredRole: UserRole): boolean {
  return ROLE_HIERARCHY[userRole] >= ROLE_HIERARCHY[requiredRole]
}

/** Who oversees the production stages (copyediting → artwork → typesetting
 *  → proofs → issues): assign staff, review files, move articles along. */
export const PRODUCTION_MANAGER_ROLES: readonly UserRole[] =
  ['SUPER_ADMIN', 'EDITOR_IN_CHIEF', 'SECTION_EDITOR', 'PRODUCTION_EDITOR', 'VENDOR_MANAGER',
   // X5, within their assignments: a publisher's works, a book.
   'PUBLISHER_MANAGER', 'PROJECT_EDITOR']

/** Who manages publisher/journal production setup: templates, covers,
 *  logos, author kits, fonts, colour/preflight/validation/licence settings. */
export const SETUP_MANAGER_ROLES: readonly UserRole[] =
  ['SUPER_ADMIN', 'EDITOR_IN_CHIEF', 'PRODUCTION_EDITOR']

export const isProductionManager = (role: string | null | undefined): boolean =>
  !!role && (PRODUCTION_MANAGER_ROLES as readonly string[]).includes(role)

export const isSetupManager = (role: string | null | undefined): boolean =>
  !!role && (SETUP_MANAGER_ROLES as readonly string[]).includes(role)

/** Peer-review workflow: screening, reviewer assignment, chasing, reading
 *  reviews. GUEST_EDITOR is limited to their special issues by the scoped
 *  database client; nobody here records decisions except via
 *  chiefEditorProcedure. */
export const EDITORIAL_ROLES: readonly UserRole[] =
  ['SUPER_ADMIN', 'EDITOR_IN_CHIEF', 'SECTION_EDITOR', 'MANAGING_EDITOR', 'GUEST_EDITOR',
   // X5, within their assignments: a publisher, a series, a volume.
   'PUBLISHER_MANAGER', 'ACQUISITIONS_EDITOR', 'VOLUME_EDITOR']
export const isEditorialStaff = (role: string | null | undefined): boolean =>
  !!role && (EDITORIAL_ROLES as readonly string[]).includes(role)

/** Research integrity: reports across journals, corrections/retractions. */
export const INTEGRITY_ROLES: readonly UserRole[] = ['SUPER_ADMIN', 'EDITOR_IN_CHIEF', 'RESEARCH_INTEGRITY_OFFICER']
export const isIntegrityStaff = (role: string | null | undefined): boolean =>
  !!role && (INTEGRITY_ROLES as readonly string[]).includes(role)

/** APC invoices, waivers, institutional agreements, journal APC prices. */
export const FINANCE_ROLES: readonly UserRole[] = ['SUPER_ADMIN', 'EDITOR_IN_CHIEF', 'FINANCE_MANAGER']
export const isFinanceStaff = (role: string | null | undefined): boolean =>
  !!role && (FINANCE_ROLES as readonly string[]).includes(role)

/** Promo kits and public journal content. */
export const MARKETING_ROLES: readonly UserRole[] = ['SUPER_ADMIN', 'EDITOR_IN_CHIEF', 'MARKETING_MANAGER']
export const isMarketingStaff = (role: string | null | undefined): boolean =>
  !!role && (MARKETING_ROLES as readonly string[]).includes(role)

/** Journal statistics (no reviewer identities). */
export const STATS_ROLES: readonly UserRole[] =
  ['SUPER_ADMIN', 'EDITOR_IN_CHIEF', 'SECTION_EDITOR', 'MANAGING_EDITOR', 'BOARD_MEMBER', 'MARKETING_MANAGER']
export const isStatsViewer = (role: string | null | undefined): boolean =>
  !!role && (STATS_ROLES as readonly string[]).includes(role)

/** Who reads and exports the organisation's audit trail (X7). */
export const AUDIT_ROLES: readonly UserRole[] = ['SUPER_ADMIN', 'EDITOR_IN_CHIEF']
export const isAuditViewer = (role: string | null | undefined): boolean =>
  !!role && (AUDIT_ROLES as readonly string[]).includes(role)

/** Roles a vendor's staff can have (User.vendorId set). */
export const VENDOR_STAFF_ROLES: readonly UserRole[] =
  ['VENDOR_MANAGER', 'COPY_EDITOR', 'ARTWORK_EDITOR', 'TYPESETTER', 'PROOF_READER']

/** Roles that write their own work: each sees only what they wrote (and,
 *  for a chapter author, the chapters they are assigned). */
export const AUTHOR_ROLES: readonly UserRole[] = ['AUTHOR', 'CO_AUTHOR', 'CHAPTER_AUTHOR']
export const isAuthorRole = (role: string | null | undefined): boolean =>
  !!role && (AUTHOR_ROLES as readonly string[]).includes(role)

/** Roles that never see the editorial/production submission list: their
 *  own pages fetch only what they need. */
export const NO_SUBMISSION_LIST_ROLES: readonly UserRole[] =
  ['FINANCE_MANAGER', 'MARKETING_MANAGER', 'BOARD_MEMBER', 'READER']

/** Submission statuses a production editor may move an article out of. */
export const PRODUCTION_STATUSES = [
  'ACCEPTED', 'COPY_EDITING', 'ARTWORK_PROCESSING', 'TYPESETTING', 'PROOF_REVIEW', 'APPROVED',
  // Book production (X4): the production-phase stages of workflows.ts.
  'READY_FOR_ASSEMBLY', 'ASSEMBLY', 'INDEXING', 'FINAL_PROOFS',
] as const
