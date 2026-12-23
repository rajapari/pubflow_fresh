import { z } from 'zod'

export const PandocJobSchema = z.object({
  type: z.literal('PANDOC'),
  submissionId: z.string().uuid(),
  outputId: z.string().uuid(),
  inputMinioKey: z.string(),
  // jats/bits: a content master (X1); its images ride along in resourceKeys.
  inputFormat: z.enum(['docx','latex','markdown','odt','jats','bits']),
  outputFormat: z.enum(['pdf','epub','html','jats','docx','bibtex']),
  options: z.object({ citationStyle: z.string().default('apa') }).default({}),
  // Files the input refers to: { "media/image1.png": storage key }.
  resourceKeys: z.record(z.string()).default({}),
})
export type PandocJob = z.infer<typeof PandocJobSchema>

export const LatexJobSchema = z.object({
  type: z.literal('LATEX'),
  submissionId: z.string().uuid(),
  outputId: z.string().uuid(),
  inputMinioKey: z.string(),
  // What the manuscript file actually is. Anything other than 'latex' is
  // converted (docx/odt/markdown → LaTeX via the Pandoc service) or
  // unpacked (zip/7z bundle, by the LaTeX service) before compiling.
  inputFormat: z.enum(['latex', 'docx', 'odt', 'markdown', 'zip', '7z', 'jats', 'bits']).default('latex'),
  documentClass: z.string().default('article'),
  engine: z.enum(['xelatex','lualatex','pdflatex']).default('xelatex'),
  passes: z.number().min(1).max(4).default(2),
  // Ported publisher template (.cls) compiled alongside the source.
  templateMinioKey: z.string().optional(),
  templateClassName: z.string().optional(),
  // A content master's images: { "media/image1.png": storage key }.
  resourceKeys: z.record(z.string()).default({}),
})
export type LatexJob = z.infer<typeof LatexJobSchema>

export const ScribusJobSchema = z.object({
  type: z.literal('SCRIBUS'),
  submissionId: z.string().uuid(),
  outputId: z.string().uuid(),
  templateMinioKey: z.string(),
  contentMinioKey: z.string(),
  assetMinioKeys: z.array(z.string()).default([]),
  outputFormat: z.enum(['PDF_X4','PDF_X3','PDF']).default('PDF_X4'),
})
export type ScribusJob = z.infer<typeof ScribusJobSchema>

export const ImageJobSchema = z.object({
  type: z.literal('IMAGE'),
  assetId: z.string().uuid(),
  submissionId: z.string().uuid(),
  inputMinioKey: z.string(),
  tasks: z.array(z.enum([
    'VALIDATE_DPI','VALIDATE_COLORMODE','CONVERT_FORMAT',
    'APPLY_ICC','GENERATE_THUMBNAIL','EXTRACT_METADATA','OPTIMIZE_WEB',
  ])),
  targetDpi: z.number().default(300),
  targetColorMode: z.enum(['RGB','CMYK','GRAYSCALE']).optional(),
})
export type ImageJob = z.infer<typeof ImageJobSchema>

export const NotificationJobSchema = z.object({
  type: z.literal('NOTIFICATION'),
  to: z.array(z.string().email()),
  template: z.enum([
    'SUBMISSION_RECEIVED','REVIEW_INVITED','REVIEW_SUBMITTED','REVIEW_REMINDER',
    'DECISION_MADE','REVISION_REQUESTED','PROOF_READY','PUBLISHED',
    'COPY_EDIT_ASSIGNED','USER_INVITED','COMPLETENESS_REPORT',
    'ARTWORK_READY','SUBMISSION_WITHDRAWN','AUTHORSHIP_CONFIRMATION','COAUTHOR_ACCESS','OUTPUT_VALIDATION_ISSUES','AUTHOR_QUERIES','AUTHOR_QUERIES_ANSWERED',
    'NOTICE_PUBLISHED','ALERT_CONFIRM','ARTICLE_ALERT',
    'REVISION_RECEIVED','COPYEDIT_READY','TYPESETTING_READY','PROOF_CHANGES_REQUESTED','PROOF_APPROVED',
    'MANUSCRIPT_VERSION_PROPOSED','MANUSCRIPT_VERSION_DECIDED',
    'SUBMISSION_ACKNOWLEDGED','RETURNED_TO_AUTHOR','REVISION_ACKNOWLEDGED','REVIEW_DECLINED','COPYEDIT_SUBMITTED','ARTWORK_REPLACEMENT_REQUESTED','ARTWORK_REPLACED',
  ]),
  data: z.record(z.unknown()),
})
export type NotificationJob = z.infer<typeof NotificationJobSchema>

// ── Intake: file classifier / separator ──────────────────
// Classifies every file in a submission bundle and routes it to the right
// AssetType. Positively separates SUPPLEMENTARY material and the single
// GRAPHICAL_ABSTRACT so they can be linked to the final deliverable.
export const IntakeFileSchema = z.object({
  minioKey: z.string(),
  filename: z.string().min(1).max(255),
  mimeType: z.string(),
  sizeBytes: z.number().int().nonnegative(),
  uploadedById: z.string().uuid(),
  // When present, re-classify (update) this existing Asset instead of creating one.
  assetId: z.string().uuid().optional(),
})
export type IntakeFile = z.infer<typeof IntakeFileSchema>

export const IntakeJobSchema = z.object({
  type: z.literal('INTAKE'),
  submissionId: z.string().uuid(),
  files: z.array(IntakeFileSchema).min(1),
  // Use AI vision to positively identify the graphical abstract among figures.
  useVision: z.boolean().default(true),
})
export type IntakeJob = z.infer<typeof IntakeJobSchema>

// ── Intake: format & completeness checker ────────────────
// Deterministic pre-desk-review checks: metadata present, manuscript file
// readable, word count, references section, figure mentions vs uploads.
// Report → WorkflowLog metadata; author notified only when checks fail.
export const CompletenessJobSchema = z.object({
  type: z.literal('COMPLETENESS'),
  submissionId: z.string().uuid(),
})
export type CompletenessJob = z.infer<typeof CompletenessJobSchema>

// ── Intake: metadata extraction ──────────────────────────
// Reads title, abstract, authors… out of a newly uploaded manuscript and
// offers them to the author (Submission.extractedMetadata).
export const MetadataJobSchema = z.object({
  type: z.literal('METADATA'),
  submissionId: z.string().uuid(),
  manuscriptId: z.string().uuid(),
})
export type MetadataJob = z.infer<typeof MetadataJobSchema>

// ── Revision: diff between manuscript versions ───────────
// Runs when the author resubmits a revision (→ REVISED): compares the
// version reviewers saw with the author's revised version so editors and
// reviewers immediately see what changed in each round.
export const RevisionDiffJobSchema = z.object({
  type: z.literal('REVISION_DIFF'),
  submissionId: z.string().uuid(),
  // Defaults: the two most recent versions.
  fromVersion: z.number().int().positive().optional(),
  toVersion: z.number().int().positive().optional(),
})
export type RevisionDiffJob = z.infer<typeof RevisionDiffJobSchema>

// ── Copyediting: pluggable style-manual engine ───────────
// In-house style is just another profile layered on top of a base manual.
export const StyleManualSchema = z.enum([
  'INHOUSE','APA7','CHICAGO17','AMA11','MLA9','VANCOUVER','IEEE','CSE','HARVARD',
])
export type StyleManual = z.infer<typeof StyleManualSchema>

export const CopyEditJobSchema = z.object({
  type: z.literal('COPYEDIT'),
  submissionId: z.string().uuid(),
  copyEditId: z.string().uuid(),
  inputMinioKey: z.string(),
  inputFormat: z.enum(['docx','markdown','latex','odt']),
  styleProfileId: z.string().uuid().optional(),
  styleManual: StyleManualSchema.default('INHOUSE'),
  // CSL style key used by the reference formatter (citeproc/Pandoc).
  cslStyle: z.string().default('apa'),
  // Extra in-house overlay instructions applied on top of the base manual.
  houseRules: z.array(z.string()).default([]),
  // Run the LLM copyeditor pass (tracked changes) after deterministic rules.
  applyAi: z.boolean().default(true),
})
export type CopyEditJob = z.infer<typeof CopyEditJobSchema>

// Sets the reference list in the journal's style (CopyEdit.referenceStyle).
export const ReferenceStyleJobSchema = z.object({
  type: z.literal('REFERENCE_STYLE'),
  submissionId: z.string().uuid(),
  copyEditId: z.string().uuid(),
  inputMinioKey: z.string(),
  inputFormat: z.enum(['docx','markdown','latex','odt']),
  cslStyle: z.string(),
})
// Suggests questions for the author (AuthorQuery rows).
export const AuthorQueriesJobSchema = z.object({
  type: z.literal('AUTHOR_QUERIES'),
  submissionId: z.string().uuid(),
  copyEditId: z.string().uuid(),
})

// ── Typesetting: publisher template porting ──────────────
// Recreates a publisher's InDesign (IDML) / LaTeX layout as a reusable
// Scribus or LaTeX template asset on the platform.
export const TemplatePortJobSchema = z.object({
  type: z.literal('TEMPLATE_PORT'),
  templateId: z.string().uuid(),
  sourceMinioKey: z.string(),
  sourceFormat: z.enum(['idml','indd','latex','pdf']),
  targetEngine: z.enum(['SCRIBUS','LATEX']),
})
export type TemplatePortJob = z.infer<typeof TemplatePortJobSchema>

// ── Proof-correction application ─────────────────────────
// Consumes ACCEPTED ProofCorrection rows for a submission: locates each
// targetText in the latest DOCX manuscript, applies the change as a new
// manuscript version, marks corrections APPLIED. Unlocatable targets are
// annotated for manual application — never guessed.
export const CorrectionApplyJobSchema = z.object({
  type: z.literal('CORRECTION_APPLY'),
  submissionId: z.string().uuid(),
  // Who requested the run (for the workflow log note).
  requestedById: z.string().uuid(),
})
export type CorrectionApplyJob = z.infer<typeof CorrectionApplyJobSchema>

// ── Preflight: pre-press PDF/X gate ───────────────────────
// Runs against a completed PDF_PRINT Output (from the latex/scribus queues).
// Blocks the submission's advance to PROOF_REVIEW until it reports 'pass'
// or 'warn' — see submission.advanceStatus.
export const PreflightJobSchema = z.object({
  type: z.literal('PREFLIGHT'),
  submissionId: z.string().uuid(),
  outputId: z.string().uuid(),
  inputMinioKey: z.string(),
})
export type PreflightJob = z.infer<typeof PreflightJobSchema>

// Layout and accessibility checks on any finished output. Same queue;
// advisory only.
export const OutputCheckJobSchema = z.object({
  type: z.enum(['LAYOUT', 'ACCESSIBILITY']),
  submissionId: z.string().uuid(),
  outputId: z.string().uuid(),
  inputMinioKey: z.string(),
  kind: z.enum(['pdf', 'html', 'epub']),
  // Findings from the LaTeX log, which only the compile step sees.
  compile: z.array(z.object({ id: z.string(), label: z.string(), status: z.enum(['pass', 'warn']), detail: z.string() })).default([]),
})
export type OutputCheckJob = z.infer<typeof OutputCheckJobSchema>

// LaTeX class names may only contain letters. Used by BOTH the template
// generator (\ProvidesClass) and the typesetting router (documentClass +
// .cls filename) — they must always agree or compilation breaks.
export function normalizeTemplateClassName(name: string): string {
  return name.replace(/[^a-zA-Z]/g, '').toLowerCase() || 'pubflowtemplate'
}

// ── XML/EPUB validation (Stage 11) ───────────────────────
// Validates generated JATS XML / EPUB outputs before they may be published.
export const XmlValidateJobSchema = z.object({
  type: z.literal('XMLVALIDATE'),
  submissionId: z.string().uuid(),
  outputId: z.string().uuid(),
  // Which validator to run — matches the Output.format that produced the file.
  kind: z.enum(['jats', 'bits', 'epub']),
  inputMinioKey: z.string(),
})
export type XmlValidateJob = z.infer<typeof XmlValidateJobSchema>

// ── Issue assembly (Stage 12) ────────────────────────────
// Compiles an issue-level PDF: generated ToC followed by every article's
// latest completed PDF in reading order.
export const IssueAssemblyJobSchema = z.object({
  type: z.literal('ISSUE_ASSEMBLY'),
  issueId: z.string().uuid(),
  // Which article PDF flavor to bind. PDF_WEB reads better on screen;
  // PDF_PRINT is for a printable issue file.
  pdfFormat: z.enum(['PDF_WEB', 'PDF_PRINT']).default('PDF_WEB'),
})
export const IssueCoverJobSchema = z.object({
  type: z.literal('ISSUE_COVER'),
  issueId: z.string().uuid(),
  // Left out: counted from the issue PDF.
  pages: z.number().int().min(2).max(3000).optional(),
  // Thickness of one leaf, in thousandths of a millimetre.
  caliperUm: z.number().int().min(30).max(500),
})
export type IssueCoverJob = z.infer<typeof IssueCoverJobSchema>
export type IssueAssemblyJob = z.infer<typeof IssueAssemblyJobSchema>

// ── Editorial intelligence (Phase C) ─────────────────────
// One queue, routed on data.type (intake-queue precedent).
export const ScreeningJobSchema = z.object({
  type: z.literal('SCREENING'),
  submissionId: z.string().uuid(),
})
export const RebuttalJobSchema = z.object({
  type: z.literal('REBUTTAL'),
  submissionId: z.string().uuid(),
})
export const SimilarityJobSchema = z.object({
  type: z.literal('SIMILARITY'),
  submissionId: z.string().uuid(),
})
// Looks up every reference of the latest manuscript in Crossref.
export const ReferencesJobSchema = z.object({
  type: z.literal('REFERENCES'),
  submissionId: z.string().uuid(),
})
// Signs of manipulation in the text and pictures of the latest manuscript.
export const IntegrityJobSchema = z.object({
  type: z.literal('INTEGRITY'),
  submissionId: z.string().uuid(),
})
// Tells the editor when a submitted review looks thin or problematic.
export const ReviewQualityJobSchema = z.object({
  type: z.literal('REVIEW_QUALITY'),
  submissionId: z.string().uuid(),
  reviewId: z.string().uuid(),
})
// Double-blind review: blind copy of one manuscript version.
export const AnonymizeJobSchema = z.object({
  type: z.literal('ANONYMIZE'),
  submissionId: z.string().uuid(),
  manuscriptId: z.string().uuid(),
  // Re-run even over an editor-provided copy.
  force: z.boolean().optional(),
})
export const EditorialJobSchema = z.discriminatedUnion('type', [
  ScreeningJobSchema, RebuttalJobSchema, SimilarityJobSchema, ReferencesJobSchema,
  IntegrityJobSchema, ReviewQualityJobSchema, AnonymizeJobSchema,
])
export type EditorialJob = z.infer<typeof EditorialJobSchema>

// ── Promotion & accessibility (Phase D) ──────────────────
export const AltTextJobSchema = z.object({
  type: z.literal('ALT_TEXT'),
  submissionId: z.string().uuid(),
  assetId: z.string().uuid(),
})
export const PromoKitJobSchema = z.object({
  type: z.literal('PROMO_KIT'),
  submissionId: z.string().uuid(),
})
export const ArchivalJobSchema = z.object({
  type: z.literal('ARCHIVAL'),
  submissionId: z.string().uuid(),
})
export const MarketingJobSchema = z.discriminatedUnion('type', [
  AltTextJobSchema, PromoKitJobSchema, ArchivalJobSchema,
])
export type MarketingJob = z.infer<typeof MarketingJobSchema>

// ── Compliance (ethics, data availability, licensing) ────
// One queue, three job kinds routed on data.type (editorial/marketing precedent).
export const EthicsCheckJobSchema = z.object({
  type: z.literal('ETHICS'),
  submissionId: z.string().uuid(),
})
export const DataAvailabilityJobSchema = z.object({
  type: z.literal('DATA_AVAILABILITY'),
  submissionId: z.string().uuid(),
})
export const LicenseCheckJobSchema = z.object({
  type: z.literal('LICENSE'),
  submissionId: z.string().uuid(),
})
// Figures and tables taken from elsewhere.
export const PermissionsJobSchema = z.object({
  type: z.literal('PERMISSIONS'),
  submissionId: z.string().uuid(),
})
export const ComplianceJobSchema = z.discriminatedUnion('type', [
  EthicsCheckJobSchema, DataAvailabilityJobSchema, LicenseCheckJobSchema, PermissionsJobSchema,
])
export type ComplianceJob = z.infer<typeof ComplianceJobSchema>

// ── APC (Article Processing Charge) invoicing ────────────
export const ApcInvoiceJobSchema = z.object({
  type: z.literal('APC_INVOICE'),
  submissionId: z.string().uuid(),
})
export type ApcInvoiceJob = z.infer<typeof ApcInvoiceJobSchema>

// A third-party tool (X2) run on one article.
export const ToolRunJobSchema = z.object({
  type: z.literal('TOOL_RUN'),
  submissionId: z.string().uuid(),
  registrationId: z.string().uuid(),
})
export type ToolRunJob = z.infer<typeof ToolRunJobSchema>

export const QUEUES = {
  PANDOC: 'pandoc',
  LATEX: 'latex',
  SCRIBUS: 'scribus',
  IMAGE: 'image',
  NOTIFICATION: 'notification',
  SCHEDULER: 'scheduler',
  INTAKE: 'intake',
  COPYEDIT: 'copyedit',
  TEMPLATE: 'template',
  CORRECTION: 'correction',
  REVISION: 'revision',
  PREFLIGHT: 'preflight',
  XMLVALIDATE: 'xmlvalidate',
  ISSUE: 'issue',
  EDITORIAL: 'editorial',
  MARKETING: 'marketing',
  COMPLIANCE: 'compliance',
  APC: 'apc',
  TOOL: 'tool',
  CONTENT: 'content',
} as const

// Content masters (X1). build: from the latest manuscript (a book of parts
// is assembled from its parts' masters). edit: from a Word or XML file sent
// back. outputs: only generate files from the master named.
export const ContentJobSchema = z.object({
  type: z.literal('CONTENT'),
  submissionId: z.string().uuid(),
  // The QUEUED row this job fills (for outputs: the master to use).
  masterId: z.string().uuid(),
  // artwork (F0): the approved figures put into the master in use.
  action: z.enum(['build', 'edit', 'outputs', 'artwork']),
  editMinioKey: z.string().optional(),
  editFormat: z.enum(['docx', 'odt', 'xml']).optional(),
  generate: z.array(z.enum(['PDF_WEB', 'PDF_PRINT', 'EPUB', 'HTML', 'JATS_XML'])).default([]),
  requestedById: z.string().uuid().optional(),
})
export type ContentJob = z.infer<typeof ContentJobSchema>
export type QueueName = (typeof QUEUES)[keyof typeof QUEUES]
