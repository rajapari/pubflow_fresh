import { z } from 'zod'

// Mirrors the Prisma `LicenseType` enum (packages/db/prisma/schema.prisma).
export const LicenseTypeSchema = z.enum([
  'CC_BY', 'CC_BY_SA', 'CC_BY_NC', 'CC_BY_NC_ND', 'CC_BY_ND', 'CC0', 'ALL_RIGHTS_RESERVED',
])
export type LicenseType = z.infer<typeof LicenseTypeSchema>

export const LICENSE_OPTIONS: Array<{ value: LicenseType; label: string }> = [
  { value: 'CC_BY',               label: 'CC BY — Attribution' },
  { value: 'CC_BY_SA',            label: 'CC BY-SA — Attribution, ShareAlike' },
  { value: 'CC_BY_NC',            label: 'CC BY-NC — Attribution, NonCommercial' },
  { value: 'CC_BY_NC_ND',         label: 'CC BY-NC-ND — Attribution, NonCommercial, NoDerivatives' },
  { value: 'CC_BY_ND',            label: 'CC BY-ND — Attribution, NoDerivatives' },
  { value: 'CC0',                 label: 'CC0 — Public Domain Dedication' },
  { value: 'ALL_RIGHTS_RESERVED', label: 'All Rights Reserved' },
]

// Author-fillable compliance fields, shared between the submission wizard
// and the edit page so both stay in sync with apps/api's updateCompliance
// input (apps/api/src/routers/submission.ts).
export const ComplianceFieldsSchema = z.object({
  ethicsStatement: z.string().max(5000).optional(),
  trialRegistrationNumber: z.string().max(200).optional(),
  fundingStatement: z.string().max(5000).optional(),
  coiStatement: z.string().max(5000).optional(),
  dataAvailabilityStatement: z.string().max(5000).optional(),
  licenseType: LicenseTypeSchema,
  agreeToCopyright: z.literal(true, {
    errorMap: () => ({ message: 'You must agree to the copyright/author terms to submit' }),
  }),
})
export type ComplianceFields = z.infer<typeof ComplianceFieldsSchema>
