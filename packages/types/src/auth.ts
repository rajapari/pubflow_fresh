import { z } from 'zod'

export const UserRoleSchema = z.enum([
  'SUPER_ADMIN','EDITOR_IN_CHIEF','SECTION_EDITOR','COPY_EDITOR',
  'ARTWORK_EDITOR','TYPESETTER','PROOF_READER','PEER_REVIEWER','AUTHOR','READER',
  'PRODUCTION_EDITOR',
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
})
export type AuthUser = z.infer<typeof AuthUserSchema>

// PRODUCTION_EDITOR ranks below SECTION_EDITOR on purpose: rank checks
// ("section editor or above") guard peer review and editorial decisions,
// which a production editor must never pass. Its production powers come
// from the explicit role groups below instead.
export const ROLE_HIERARCHY: Record<UserRole, number> = {
  SUPER_ADMIN: 100, EDITOR_IN_CHIEF: 80, SECTION_EDITOR: 60, PRODUCTION_EDITOR: 55,
  COPY_EDITOR: 50, ARTWORK_EDITOR: 50, TYPESETTER: 50, PROOF_READER: 40,
  PEER_REVIEWER: 30, AUTHOR: 20, READER: 10,
}

export function hasMinRole(userRole: UserRole, requiredRole: UserRole): boolean {
  return ROLE_HIERARCHY[userRole] >= ROLE_HIERARCHY[requiredRole]
}

/** Who oversees the production stages (copyediting → artwork → typesetting
 *  → proofs → issues): assign staff, review files, move articles along. */
export const PRODUCTION_MANAGER_ROLES: readonly UserRole[] =
  ['SUPER_ADMIN', 'EDITOR_IN_CHIEF', 'SECTION_EDITOR', 'PRODUCTION_EDITOR']

/** Who manages publisher/journal production setup: templates, covers,
 *  logos, author kits, fonts, colour/preflight/validation/licence settings. */
export const SETUP_MANAGER_ROLES: readonly UserRole[] =
  ['SUPER_ADMIN', 'EDITOR_IN_CHIEF', 'PRODUCTION_EDITOR']

export const isProductionManager = (role: string | null | undefined): boolean =>
  !!role && (PRODUCTION_MANAGER_ROLES as readonly string[]).includes(role)

export const isSetupManager = (role: string | null | undefined): boolean =>
  !!role && (SETUP_MANAGER_ROLES as readonly string[]).includes(role)

/** Submission statuses a production editor may move an article out of. */
export const PRODUCTION_STATUSES = [
  'ACCEPTED', 'COPY_EDITING', 'ARTWORK_PROCESSING', 'TYPESETTING', 'PROOF_REVIEW', 'APPROVED',
] as const
