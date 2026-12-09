// Conflict-of-interest checks for peer-reviewer selection, shared by the
// reviewer matcher (editorial.suggestReviewers) and review.assignReviewer.
//
// Two kinds:
//   - hard: the reviewer IS an author, or already has an open invitation on
//     this submission. Never assignable.
//   - affiliation: the reviewer shares an institution with the submitting
//     author or a co-author. A warning the editor can knowingly override,
//     because affiliation strings are free text and matching is heuristic.

const OPEN_REVIEW = ['INVITED', 'ACCEPTED', 'IN_PROGRESS', 'OVERDUE']

// Parts of an affiliation that name an institution. Departments, schools
// and faculties are shared across unrelated universities ("Department of
// Biology"), and countries/cities across everything, so only these count
// when the full strings differ.
const INSTITUTION = /\b(universit\w*|univ|institut\w*|college|hospital|academy|laborator\w*|clinic|inc|ltd|llc|gmbh|corporation|company|council|agency|foundation)\b/
const SUBUNIT     = /^(dept|department|school|faculty|division|section|unit|centre|center|program|programme)\b/

export function normalizeAffiliation(s: string): string {
  return s
    .normalize('NFKD').replace(/\p{M}/gu, '') // drop accents (combining marks)
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^\p{L}\p{N},;]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^the /, '')
}

function institutionParts(s: string): Set<string> {
  const norm = normalizeAffiliation(s)
  const parts = new Set<string>()
  if (norm) parts.add(norm.replace(/[,;]/g, '').replace(/\s+/g, ' ').trim())
  for (const raw of norm.split(/[,;]/)) {
    const p = raw.trim().replace(/^the /, '')
    if (p && INSTITUTION.test(p) && !SUBUNIT.test(p)) parts.add(p)
  }
  return parts
}

/** The institution two affiliations share, or null. */
export function sharedInstitution(a: string | null | undefined, b: string | null | undefined): string | null {
  if (!a?.trim() || !b?.trim()) return null
  const pa = institutionParts(a)
  for (const p of institutionParts(b)) if (pa.has(p)) return p
  return null
}

export interface CoiSubmission {
  id: string
  author: { id: string; email: string; affiliation: string | null }
  coAuthors: unknown
}

export interface CoiReviewer {
  id: string
  email: string
  affiliation: string | null
  assignedReviews: Array<{ status: string; submission: { id: string } }>
}

export interface Coi {
  hard: string | null
  affiliation: string | null
}

export function checkConflicts(sub: CoiSubmission, r: CoiReviewer): Coi {
  const email = r.email.toLowerCase()
  const coAuthors = Array.isArray(sub.coAuthors)
    ? (sub.coAuthors as Array<{ name?: string; email?: string; affiliation?: string }>)
    : []

  let hard: string | null = null
  if (r.id === sub.author.id || email === sub.author.email.toLowerCase()) hard = 'is the submitting author'
  else if (coAuthors.some((c) => c.email?.toLowerCase() === email)) hard = 'is a co-author'
  else if (r.assignedReviews.some((rev) => rev.submission.id === sub.id && OPEN_REVIEW.includes(rev.status)))
    hard = 'already has an open invitation for this submission'

  let affiliation: string | null = null
  const authorShared = sharedInstitution(r.affiliation, sub.author.affiliation)
  if (authorShared) affiliation = `same institution as the author (${r.affiliation})`
  else {
    for (const c of coAuthors) {
      if (sharedInstitution(r.affiliation, c.affiliation)) {
        affiliation = `same institution as co-author ${c.name || c.email || ''} (${r.affiliation})`.replace(/\s+\(/, ' (')
        break
      }
    }
  }
  return { hard, affiliation }
}
