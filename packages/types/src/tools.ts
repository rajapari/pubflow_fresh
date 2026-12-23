// Tool contract and registry (X2). Every tool that works on a manuscript —
// PubFlow's own bots and third-party tools registered by an organisation —
// is described by a manifest and answers in one shape:
//   { suggestions, report, confidence }
// Tools never edit anything themselves: they suggest, a person decides.
// The result schema is strict, so a third-party answer carrying anything
// else (an edited document, say) is refused rather than silently applied.
// Each journal, publisher or the whole organisation switches tools on or off.
import { z } from 'zod'
import { SubmissionStatusSchema } from './submission.js'

/** What a tool may ask PubFlow to send it. */
export const TOOL_INPUTS = ['metadata', 'manuscript', 'manuscriptText'] as const
export type ToolInput = typeof TOOL_INPUTS[number]
export const TOOL_INPUT_LABELS: Record<ToolInput, string> = {
  metadata: 'Title, abstract and keywords',
  manuscript: 'The manuscript file',
  manuscriptText: 'The manuscript as plain text',
}

/** What it gives back, besides the report (informational, for people). */
export const TOOL_OUTPUTS = ['suggestions', 'report', 'queries', 'scores'] as const

const key = z.string().regex(/^[a-z0-9][a-z0-9-]{1,48}$/, 'Use 2–49 lower-case letters, digits and hyphens')

export const ToolManifestSchema = z.object({
  key,
  name: z.string().trim().min(2).max(100),
  description: z.string().trim().max(500).default(''),
  /** Semantic version: recorded with every run. */
  version: z.string().regex(/^\d+\.\d+\.\d+([-+][0-9A-Za-z.-]+)?$/, 'Use a version like 1.0.0'),
  /** The status an article enters when the tool runs. */
  stage: SubmissionStatusSchema,
  appliesTo: z.array(z.enum(['journal', 'book'])).min(1).default(['journal']),
  inputs: z.array(z.enum(TOOL_INPUTS)).min(1),
  outputs: z.array(z.enum(TOOL_OUTPUTS)).min(1).default(['suggestions', 'report']),
  /** BCP 47 language codes, or "*" for any. */
  languages: z.array(z.string().regex(/^(\*|[a-z]{2,3}(-[A-Za-z0-9]{2,8})*)$/)).min(1).default(['*']),
  /** ISO 15924 script codes (Latn, Deva, Taml…), or "*" for any. */
  scripts: z.array(z.string().regex(/^(\*|[A-Z][a-z]{3})$/)).min(1).default(['*']),
  /** Roughly what one run costs the organisation; null when free. */
  costPerRun: z.object({
    amount: z.number().nonnegative(),
    currency: z.string().regex(/^[A-Z]{3}$/),
    basis: z.enum(['run', '1000 words']).default('run'),
  }).nullable().default(null),
  usesAi: z.boolean().default(false),
  vendor: z.string().trim().max(100).default('PubFlow'),
})
export type ToolManifest = z.infer<typeof ToolManifestSchema>

export const ToolSuggestionSchema = z.object({
  /** Where: a section, paragraph, figure number or quoted context. */
  location: z.string().max(500),
  original: z.string().max(5000).optional(),
  suggestion: z.string().max(5000),
  rule: z.string().max(200).optional(),
  severity: z.enum(['required', 'recommended', 'info']).default('recommended'),
}).strict()
export type ToolSuggestion = z.infer<typeof ToolSuggestionSchema>

export const TOOL_MAX_SUGGESTIONS = 2000

export const ToolResultSchema = z.object({
  suggestions: z.array(ToolSuggestionSchema).max(TOOL_MAX_SUGGESTIONS),
  report: z.record(z.unknown()),
  /** 0 (a guess) to 1 (certain), for the run as a whole. */
  confidence: z.number().min(0).max(1),
}).strict()
export type ToolResult = z.infer<typeof ToolResultSchema>

/** Explains a refused result in one line, for the run record. */
export function toolResultProblem(value: unknown): string | null {
  const r = ToolResultSchema.safeParse(value)
  if (r.success) return null
  const i = r.error.issues[0]!
  const where = i.path.join('.') || 'result'
  return i.code === 'unrecognized_keys'
    ? `${where}: unexpected ${i.keys.join(', ')} (tools suggest; they never return edited files)`
    : `${where}: ${i.message}`
}

// ── PubFlow's own tools ─────────────────────────────────
// The bots started by stage dispatch. Their manifests live here; the
// version moves when a bot's behaviour changes.

const builtin = (m: Omit<z.input<typeof ToolManifestSchema>, 'vendor'>): ToolManifest => ToolManifestSchema.parse({ ...m, vendor: 'PubFlow' })
const AI_COST = { amount: 0.05, currency: 'USD', basis: 'run' } as const

export const BUILTIN_TOOLS: readonly ToolManifest[] = [
  builtin({ key: 'completeness', name: 'Format and completeness check', version: '1.0.0', stage: 'SUBMITTED', inputs: ['metadata', 'manuscript'], outputs: ['report'], description: 'Required statements, files and metadata present.' }),
  builtin({ key: 'screening', name: 'Desk screening', version: '1.0.0', stage: 'SUBMITTED', inputs: ['metadata', 'manuscriptText'], outputs: ['report', 'scores'], usesAi: true, costPerRun: AI_COST, description: 'Scope fit and desk-triage notes for the editor.' }),
  builtin({ key: 'similarity', name: 'Similarity check', version: '1.0.0', stage: 'SUBMITTED', inputs: ['manuscript'], outputs: ['report', 'scores'], costPerRun: { amount: 0.5, currency: 'USD', basis: 'run' }, description: 'Overlap with published work (Copyleaks).' }),
  builtin({ key: 'references', name: 'Reference check', version: '1.0.0', stage: 'SUBMITTED', inputs: ['manuscriptText'], outputs: ['report'], description: 'Each reference looked up; retracted or unknown works flagged.' }),
  builtin({ key: 'integrity', name: 'Integrity check', version: '1.0.0', stage: 'SUBMITTED', inputs: ['manuscriptText'], outputs: ['report'], usesAi: true, costPerRun: AI_COST, description: 'Signs of paper-mill text and manipulated content.' }),
  builtin({ key: 'ethics', name: 'Ethics and funding statements', version: '1.0.0', stage: 'SUBMITTED', inputs: ['metadata', 'manuscriptText'], outputs: ['report'], usesAi: true, costPerRun: AI_COST }),
  builtin({ key: 'data-availability', name: 'Data availability links', version: '1.0.0', stage: 'SUBMITTED', inputs: ['manuscriptText'], outputs: ['report'] }),
  builtin({ key: 'license', name: 'Licence and copyright', version: '1.0.0', stage: 'SUBMITTED', inputs: ['metadata'], outputs: ['report'] }),
  builtin({ key: 'permissions', name: 'Permissions for reused material', version: '1.0.0', stage: 'SUBMITTED', inputs: ['manuscriptText'], outputs: ['report', 'suggestions'], usesAi: true, costPerRun: AI_COST }),
  builtin({ key: 'intake-classify', name: 'File sorting', version: '1.0.0', stage: 'SUBMITTED', inputs: ['manuscript'], outputs: ['report'], usesAi: true, costPerRun: AI_COST, description: 'Supplementary material and graphical abstract told apart.' }),
  builtin({ key: 'revision-diff', name: 'Revision comparison', version: '1.0.0', stage: 'REVISED', inputs: ['manuscriptText'], outputs: ['report'] }),
  builtin({ key: 'rebuttal', name: 'Response to reviewers check', version: '1.0.0', stage: 'REVISED', inputs: ['manuscriptText'], outputs: ['report'], usesAi: true, costPerRun: AI_COST }),
  builtin({ key: 'style-manual', name: 'Style-Manual Engine', version: '2.0.0', stage: 'COPY_EDITING', inputs: ['manuscriptText'], outputs: ['suggestions', 'report'], languages: ['en'], scripts: ['Latn'], usesAi: true, costPerRun: { amount: 0.2, currency: 'USD', basis: 'run' }, description: 'Grammar and mechanics (LanguageTool) and the journal’s style manual, as suggested edits.' }),
  builtin({ key: 'reference-style', name: 'Reference styling', version: '1.0.0', stage: 'COPY_EDITING', inputs: ['manuscriptText'], outputs: ['suggestions'], description: 'References set in the journal’s citation style.' }),
  builtin({ key: 'author-queries', name: 'Author query suggestions', version: '1.0.0', stage: 'COPY_EDITING', inputs: ['manuscriptText'], outputs: ['queries'], usesAi: true, costPerRun: AI_COST }),
  builtin({ key: 'artwork-qa', name: 'Image QA', version: '1.0.0', stage: 'ARTWORK_PROCESSING', inputs: ['manuscript'], outputs: ['report'], description: 'Resolution, colour mode and format of each figure.' }),
  builtin({ key: 'alt-text', name: 'Alt-text drafts', version: '1.0.0', stage: 'ARTWORK_PROCESSING', inputs: ['manuscript'], outputs: ['suggestions'], usesAi: true, costPerRun: AI_COST }),
  builtin({ key: 'content-master', name: 'Content master', version: '1.0.0', stage: 'TYPESETTING', inputs: ['metadata', 'manuscript'], outputs: ['report'], description: 'The article as JATS or the book as BITS; the typesetter makes PDF, EPUB and HTML from it.' }),
  builtin({ key: 'apc-invoice', name: 'APC invoice', version: '1.0.0', stage: 'ACCEPTED', inputs: ['metadata'], outputs: ['report'] }),
  builtin({ key: 'promo-kit', name: 'Promotion kit', version: '1.0.0', stage: 'PUBLISHED', inputs: ['metadata'], outputs: ['suggestions', 'report'], usesAi: true, costPerRun: AI_COST }),
  builtin({ key: 'archival', name: 'Archive deposits', version: '1.0.0', stage: 'PUBLISHED', inputs: ['metadata'], outputs: ['report'] }),
]

export const BUILTIN_TOOL_KEYS = BUILTIN_TOOLS.map(t => t.key)
export const builtinTool = (key: string): ToolManifest | undefined => BUILTIN_TOOLS.find(t => t.key === key)
