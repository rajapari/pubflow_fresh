import { z } from 'zod'

// ORCID iDs are a 16-digit number grouped NNNN-NNNN-NNNN-NNNK, where K is an
// ISO 7064 MOD 11-2 checksum digit (0-9 or X) over the first 15 digits —
// https://support.orcid.org/hc/en-us/articles/360006897674. Format alone
// ("1234" passed every check before this) isn't enough: the checksum is
// what actually distinguishes a real ORCID from four random digits.
const ORCID_FORMAT = /^(\d{4})-(\d{4})-(\d{4})-(\d{3}[\dX])$/

export function normalizeOrcid(value: string): string {
  // Accept a pasted full profile URL ("https://orcid.org/0000-...") as well
  // as the bare id — a real UX failure mode, not a hypothetical one: it's
  // exactly what someone copying their ORCID from its own profile page gets.
  return value.trim().replace(/^https?:\/\/(www\.)?orcid\.org\//i, '')
}

export function isValidOrcid(value: string): boolean {
  const normalized = normalizeOrcid(value)
  const match = ORCID_FORMAT.exec(normalized)
  if (!match) return false

  const digits = match.slice(1, 4).join('') + match[4]!.slice(0, 3)
  const checkChar = match[4]!.slice(3)

  let total = 0
  for (const ch of digits) total = (total + Number(ch)) * 2
  const remainder = total % 11
  const result = (12 - remainder) % 11
  const expectedCheckChar = result === 10 ? 'X' : String(result)

  return checkChar === expectedCheckChar
}

export const OrcidSchema = z.string()
  .transform(normalizeOrcid)
  .refine(isValidOrcid, { message: 'Enter a valid ORCID iD, e.g. 0000-0002-1825-0097' })

// Optional variant for fields where ORCID is not required — '' or undefined
// pass through untouched instead of failing the format check.
export const OptionalOrcidSchema = z.union([z.literal(''), OrcidSchema]).optional()

// Same, but also accepts/returns null — for a profile-style field that's
// cleared by sending null rather than omitting it.
export const NullableOrcidSchema = z.union([z.literal(''), OrcidSchema]).nullable().optional()
