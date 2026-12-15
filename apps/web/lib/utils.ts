import { clsx, type ClassValue } from 'clsx'
import { twMerge } from 'tailwind-merge'

export function cn(...inputs: ClassValue[]) { return twMerge(clsx(inputs)) }

export function formatDate(d: Date | string) {
  return new Intl.DateTimeFormat('en-GB', { day:'numeric', month:'short', year:'numeric' }).format(new Date(d))
}

/** "10 December 2026": for public pages. */
export function formatLongDate(d: Date | string) {
  return new Intl.DateTimeFormat('en-GB', { day:'numeric', month:'long', year:'numeric' }).format(new Date(d))
}

/** Where an article appeared, for public pages. A numbered issue keeps its
 *  cover year: "Vol. 3 No. 2 (2026)". A special issue goes by its name and the
 *  year the article came out: "Deep Learning Methods (2026)". */
export function issueLabel(
  issue: { volume?: number | null; number?: number | null; year: number; title?: string | null; isSpecial?: boolean },
  publishedAt?: Date | string | null,
) {
  const numbers = [issue.volume != null && `Vol. ${issue.volume}`, issue.number != null && `No. ${issue.number}`]
    .filter(Boolean).join(' ')
  const byName = issue.isSpecial || !numbers
  const year = byName && publishedAt ? new Date(publishedAt).getFullYear() : issue.year
  const name = byName ? [issue.title || (issue.isSpecial ? 'Special issue' : ''), numbers].filter(Boolean).join(', ') : numbers
  return name ? `${name} (${year})` : String(year)
}

export function formatBytes(bytes: number) {
  if (!bytes) return '0 B'
  const k = 1024, s = ['B','KB','MB','GB']
  const i = Math.floor(Math.log(bytes) / Math.log(k))
  return `${(bytes / Math.pow(k, i)).toFixed(1)} ${s[i]}`
}

// Covers both SubmissionStatus and ReviewStatus — StatusBadge is used for
// both, and several of their status codes happened to already overlap
// (SUBMITTED, ACCEPTED), which hid that the ReviewStatus-only codes
// (INVITED, DECLINED, IN_PROGRESS, OVERDUE) had no friendly label at all
// and fell back to showing the raw enum value.
export const STATUS_LABELS: Record<string, string> = {
  DRAFT:'Draft', SUBMITTED:'Submitted', DESK_REVIEW:'Desk Review',
  PEER_REVIEW:'Peer Review', REVISION_REQUIRED:'Revision Required',
  REVISED:'Revised', ACCEPTED:'Accepted', COPY_EDITING:'Copy Editing',
  ARTWORK_PROCESSING:'Artwork Processing', TYPESETTING:'Typesetting',
  PROOF_REVIEW:'Proof Review', APPROVED:'Approved',
  PUBLISHED:'Published', REJECTED:'Rejected', WITHDRAWN:'Withdrawn',
  INVITED:'Invited', DECLINED:'Declined', IN_PROGRESS:'In Progress', OVERDUE:'Overdue', CANCELLED:'Cancelled',
  // Copy-edit, proof-review, asset and output statuses share StatusBadge too
  ASSIGNED:'Assigned', OPEN:'Open', REVISION_REQUESTED:'Revision Requested',
  NEEDS_REVISION:'Needs Revision', PENDING:'Pending', PROCESSING:'Processing',
  QUEUED:'Queued', COMPLETED:'Completed', FAILED:'Failed',
}

// Editorial decisions and reviewer recommendations.
export const DECISION_LABELS: Record<string, string> = {
  ACCEPT:'Accept', MINOR_REVISION:'Minor revision', MAJOR_REVISION:'Major revision',
  REJECT:'Reject', DESK_REJECT:'Desk reject',
}

/** Output file formats as readers know them. */
export const FORMAT_LABELS: Record<string, string> = {
  PDF_PRINT: 'PDF (Print)', PDF_WEB: 'PDF (Web)', EPUB: 'EPUB', HTML: 'HTML', JATS_XML: 'JATS XML',
  DOCX: 'DOCX', BIBTEX: 'BibTeX', JSON_LD: 'JSON-LD',
}
export const formatLabel = (code: string): string => FORMAT_LABELS[code] ?? labelFor(code)

/** Typesetting engines as their own names are written. */
export const ENGINE_LABELS: Record<string, string> = {
  LATEX: 'LaTeX', PANDOC: 'Pandoc', SCRIBUS: 'Scribus',
}

export function engineLabel(code: string | null | undefined): string {
  if (!code) return ''
  return ENGINE_LABELS[code] ?? labelFor(code)
}

/** Human label for any status/decision code. Unknown codes are turned into
 *  words ("SOME_CODE" → "Some code") rather than shown raw. */
export function labelFor(code: string | null | undefined): string {
  if (!code) return ''
  const known = STATUS_LABELS[code] ?? DECISION_LABELS[code]
  if (known) return known
  const words = code.toLowerCase().replace(/_/g, ' ')
  return words.charAt(0).toUpperCase() + words.slice(1)
}

// Shared across every page that shows a user's role (Sidebar, profile,
// reviewer-assignment dropdowns, …) — a raw `role.replace(/_/g, ' ')` only
// swaps the underscore and leaves the rest as-is, so "EDITOR_IN_CHIEF"
// became "EDITOR IN CHIEF" and "AUTHOR" (no underscore at all) stayed
// exactly as raw as the enum itself.
export const ROLE_LABELS: Record<string, string> = {
  SUPER_ADMIN:     'Super Admin',
  EDITOR_IN_CHIEF: 'Editor in Chief',
  SECTION_EDITOR:  'Section Editor',
  MANAGING_EDITOR: 'Managing Editor',
  GUEST_EDITOR:    'Guest Editor',
  PRODUCTION_EDITOR: 'Production Editor',
  VENDOR_MANAGER:  'Vendor Project Manager',
  COPY_EDITOR:     'Copy Editor',
  ARTWORK_EDITOR:  'Artwork Editor',
  TYPESETTER:      'Typesetter',
  PROOF_READER:    'Proof Reader',
  PEER_REVIEWER:   'Peer Reviewer',
  RESEARCH_INTEGRITY_OFFICER: 'Research Integrity Officer',
  FINANCE_MANAGER: 'Finance / APC Manager',
  MARKETING_MANAGER: 'Marketing Manager',
  BOARD_MEMBER:    'Board Member / Observer',
  AUTHOR:          'Author',
  CO_AUTHOR:       'Co-author',
  READER:          'Reader',
  // Books and the publisher level (X5).
  PUBLISHER_MANAGER:   'Publisher Manager',
  ACQUISITIONS_EDITOR: 'Acquisitions Editor',
  SERIES_EDITOR:       'Series Editor',
  VOLUME_EDITOR:       'Volume Editor',
  CHAPTER_AUTHOR:      'Chapter Author',
  PROJECT_EDITOR:      'Project Editor',
  INDEXER:             'Indexer',
  COVER_DESIGNER:      'Cover Designer',
  RIGHTS_PERMISSIONS_MANAGER: 'Rights and Permissions Manager',
  ROYALTIES_MANAGER:   'Royalties Manager',
}

export const STATUS_COLORS: Record<string, string> = {
  DRAFT:'bg-gray-100 text-gray-600', SUBMITTED:'bg-blue-100 text-blue-700',
  DESK_REVIEW:'bg-yellow-100 text-yellow-700', PEER_REVIEW:'bg-purple-100 text-purple-700',
  REVISION_REQUIRED:'bg-orange-100 text-orange-700', REVISED:'bg-cyan-100 text-cyan-700',
  ACCEPTED:'bg-green-100 text-green-700', COPY_EDITING:'bg-teal-100 text-teal-700',
  ARTWORK_PROCESSING:'bg-pink-100 text-pink-700', TYPESETTING:'bg-indigo-100 text-indigo-700',
  PROOF_REVIEW:'bg-violet-100 text-violet-700', APPROVED:'bg-emerald-100 text-emerald-700',
  PUBLISHED:'bg-green-200 text-green-800', REJECTED:'bg-red-100 text-red-700',
  WITHDRAWN:'bg-gray-100 text-gray-400',
  PROPOSAL_REVIEW:'bg-purple-100 text-purple-700', CONTRACT:'bg-lime-100 text-lime-700',
  MANUSCRIPT_DELIVERY:'bg-amber-100 text-amber-700', DEVELOPMENTAL_EDIT:'bg-fuchsia-100 text-fuchsia-700',
  CHAPTERS_IN_PROGRESS:'bg-sky-100 text-sky-700', READY_FOR_ASSEMBLY:'bg-emerald-100 text-emerald-700',
  ASSEMBLY:'bg-indigo-100 text-indigo-700', INDEXING:'bg-blue-100 text-blue-700',
  FINAL_PROOFS:'bg-violet-100 text-violet-700',
  STRUCTURAL_EDIT:'bg-fuchsia-100 text-fuchsia-700', LINE_EDIT:'bg-pink-100 text-pink-700',
  SENSITIVITY_READ:'bg-rose-100 text-rose-700', FACT_CHECK:'bg-amber-100 text-amber-700',
  LEGAL_READ:'bg-orange-100 text-orange-700', ENTRIES_IN_PROGRESS:'bg-sky-100 text-sky-700',
  VOLUMES_IN_PROGRESS:'bg-sky-100 text-sky-700',
  INVITED:'bg-sky-100 text-sky-700', DECLINED:'bg-gray-100 text-gray-500',
  IN_PROGRESS:'bg-blue-100 text-blue-700', OVERDUE:'bg-red-100 text-red-700',
  CANCELLED:'bg-gray-100 text-gray-500',
  ASSIGNED:'bg-sky-100 text-sky-700', OPEN:'bg-gray-100 text-gray-600',
  REVISION_REQUESTED:'bg-orange-100 text-orange-700', NEEDS_REVISION:'bg-amber-100 text-amber-700',
  PENDING:'bg-gray-100 text-gray-600', PROCESSING:'bg-blue-100 text-blue-700',
  QUEUED:'bg-gray-100 text-gray-600', COMPLETED:'bg-green-100 text-green-700', FAILED:'bg-red-100 text-red-700',
}
