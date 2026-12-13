// Structure import (X4): a publisher's metadata file (JATS, BITS, Crossref,
// ONIX or their own XML) becomes a journal's issues and articles, or a
// book list's books, volumes, chapters and entries, each following its
// workflow at a chosen stage. Every format is read into this one shape;
// the publisher previews and corrects it, then PubFlow creates it.
import { z } from 'zod'
import { SubmissionStatusSchema } from './submission.js'
import { WORKFLOW_KEYS } from './workflows.js'

export const IMPORT_SOURCES = ['jats', 'bits', 'crossref', 'onix', 'custom'] as const
export type ImportSource = typeof IMPORT_SOURCES[number]

export const IMPORT_SOURCE_LABELS: Record<ImportSource, string> = {
  jats: 'JATS (journal articles)',
  bits: 'BITS (books and chapters)',
  crossref: 'Crossref deposit',
  onix: 'ONIX for Books 3.0',
  custom: 'Your own XML (with a field mapping)',
}

/** Contributor roles as the files name them. PubFlow accounts get the
 *  AUTHOR role; the rest is kept on the work until the book roles (X5). */
export const CONTRIBUTOR_ROLES = ['author', 'editor', 'volume-editor', 'series-editor', 'translator', 'illustrator', 'foreword', 'other'] as const
export type ContributorRole = typeof CONTRIBUTOR_ROLES[number]

export const ImportContributorSchema = z.object({
  name: z.string().min(1).max(300),
  email: z.string().email().max(320).optional(),
  orcid: z.string().max(40).optional(),
  affiliation: z.string().max(500).optional(),
  role: z.enum(CONTRIBUTOR_ROLES),
  /** The corresponding author or lead editor: holds the submission. */
  lead: z.boolean().default(false),
  /** match: an existing account; invite: email them an account; none: listed only. */
  account: z.enum(['match', 'invite', 'none']).default('none'),
  /** Filled in by the preview when an account matches. */
  userId: z.string().uuid().optional(),
})
export type ImportContributor = z.infer<typeof ImportContributorSchema>

export type ImportItem = {
  /** Stable id from the file (DOI, ISBN or the file's own id): a second
   *  import of the same file updates instead of duplicating. */
  ref: string
  workflowKey: typeof WORKFLOW_KEYS[number]
  status: z.infer<typeof SubmissionStatusSchema>
  title: string
  subtitle?: string
  abstract?: string
  keywords: string[]
  doi?: string
  isbn?: string
  /** Reading order inside its issue or book. */
  order?: number
  /** The issue it belongs to (journals). */
  issueRef?: string
  publishedAt?: string
  contributors: ImportContributor[]
  /** Everything else worth keeping: series, edition, volume number,
   *  publisher, subjects, language, a monograph's chapter list… */
  extra: Record<string, string | number | boolean | string[] | null>
  /** Parts that run their own workflow (chapters, entries, volumes). */
  children: ImportItem[]
  /** Set by the preview: the submission this ref already created. */
  existingId?: string
}

export const ImportItemSchema: z.ZodType<ImportItem> = z.lazy(() => z.object({
  ref: z.string().min(1).max(300),
  workflowKey: z.enum(WORKFLOW_KEYS),
  status: SubmissionStatusSchema,
  title: z.string().min(1).max(1000),
  subtitle: z.string().max(1000).optional(),
  abstract: z.string().max(20000).optional(),
  keywords: z.array(z.string().max(200)).max(50),
  doi: z.string().max(300).optional(),
  isbn: z.string().max(40).optional(),
  order: z.number().int().optional(),
  issueRef: z.string().max(300).optional(),
  publishedAt: z.string().max(40).optional(),
  contributors: z.array(ImportContributorSchema).max(500),
  extra: z.record(z.union([z.string(), z.number(), z.boolean(), z.array(z.string()), z.null()])),
  children: z.array(ImportItemSchema).max(2000),
  existingId: z.string().uuid().optional(),
})) as z.ZodType<ImportItem>

export const ImportIssueSchema = z.object({
  ref: z.string().min(1).max(300),
  volume: z.number().int().optional(),
  number: z.number().int().optional(),
  year: z.number().int().min(1000).max(9999),
  title: z.string().max(1000).optional(),
  isSpecial: z.boolean().default(false),
  publishedAt: z.string().max(40).optional(),
})
export type ImportIssue = z.infer<typeof ImportIssueSchema>

export const ImportStructureSchema = z.object({
  source: z.enum(IMPORT_SOURCES),
  publication: z.object({
    title: z.string().max(500).optional(),
    type: z.enum(['JOURNAL', 'BOOK', 'BOOK_SERIES', 'PROCEEDINGS']),
    issn: z.string().max(40).optional(),
    isbn: z.string().max(40).optional(),
    publisherName: z.string().max(500).optional(),
  }),
  issues: z.array(ImportIssueSchema).max(2000),
  items: z.array(ImportItemSchema).max(5000),
  warnings: z.array(z.string()),
})
export type ImportStructure = z.infer<typeof ImportStructureSchema>

// ── Mapping for a publisher's own XML ───────────────────
// Paths are slash-separated element names relative to the current element;
// "@name" reads an attribute ("contrib/@role"). A level repeats: each
// element its path finds is one item, and `children` is the level below.

const path = z.string().max(300)
export type ImportMappingLevel = {
  path: string
  fields: {
    title: string; subtitle?: string; abstract?: string; keywords?: string
    doi?: string; isbn?: string; ref?: string; order?: string; year?: string
    /** A value here (any non-empty text) means the work is published. */
    published?: string
    /** A value here picks the workflow through `kinds`. */
    kind?: string
  }
  contributors?: { path: string; name?: string; givenName?: string; surname?: string; email?: string; orcid?: string; affiliation?: string; role?: string }
  /** The `kind` value → workflow. */
  kinds?: Record<string, typeof WORKFLOW_KEYS[number]>
  defaultWorkflow: typeof WORKFLOW_KEYS[number]
  children?: ImportMappingLevel
}
export const ImportMappingLevelSchema: z.ZodType<ImportMappingLevel> = z.lazy(() => z.object({
  path,
  fields: z.object({
    title: path, subtitle: path.optional(), abstract: path.optional(), keywords: path.optional(),
    doi: path.optional(), isbn: path.optional(), ref: path.optional(), order: path.optional(), year: path.optional(),
    published: path.optional(), kind: path.optional(),
  }),
  contributors: z.object({
    path, name: path.optional(), givenName: path.optional(), surname: path.optional(),
    email: path.optional(), orcid: path.optional(), affiliation: path.optional(), role: path.optional(),
  }).optional(),
  kinds: z.record(z.enum(WORKFLOW_KEYS)).optional(),
  defaultWorkflow: z.enum(WORKFLOW_KEYS),
  children: ImportMappingLevelSchema.optional(),
})) as z.ZodType<ImportMappingLevel>

export const ImportMappingSchema = z.object({
  publication: z.object({ title: path.optional(), issn: path.optional(), isbn: path.optional(), publisher: path.optional() }).default({}),
  items: ImportMappingLevelSchema,
})
export type ImportMapping = z.infer<typeof ImportMappingSchema>

/** A worked example the setup page shows and tests use. */
export const EXAMPLE_IMPORT_MAPPING: ImportMapping = {
  publication: { title: 'catalogue/@name' },
  items: {
    path: 'catalogue/title',
    fields: { title: 'name', ref: '@id', isbn: 'isbn', abstract: 'blurb', kind: '@kind', published: 'released', year: 'year' },
    contributors: { path: 'people/person', name: 'name', email: 'email', role: '@role' },
    kinds: { monograph: 'book', edited: 'edited-volume', novel: 'trade-fiction', reference: 'reference-work' },
    defaultWorkflow: 'book',
    children: {
      path: 'chapters/chapter',
      fields: { title: 'name', ref: '@id', order: '@n' },
      contributors: { path: 'person', name: 'name', email: 'email', role: '@role' },
      defaultWorkflow: 'chapter',
    },
  },
}
