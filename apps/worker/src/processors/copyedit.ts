// ── Copyedit style-manual bot ────────────────────────────
// Runs the pluggable style engine for one CopyEdit assignment:
//   1. Extract plain text from the manuscript (Pandoc service → markdown)
//   2. Deterministic mechanics pass — LanguageTool with the manual's language
//      variant and rule set (packages: see lib/style-manuals.ts)
//   3. LLM copyeditor pass — manual-specific guidance + in-house overlay rules,
//      returning structured suggested edits (never auto-applied; the human
//      copyeditor reviews them in the dashboard)
// The combined result is stored on CopyEdit.botReport for the UI.
import type { Job } from 'bullmq'
import type { Prisma } from '@pubflow/db'
import { AuthorQueriesJobSchema, CopyEditJobSchema, ReferenceStyleJobSchema, builtinTool, TOOL_MAX_SUGGESTIONS, type ToolResult, type ToolSuggestion } from '@pubflow/types'
import { runThroughContract } from '../lib/tools.js'
import { prisma } from '../lib/prisma.js'
import { downloadFromMinio, uploadToMinio } from '../lib/storage.js'
import { aiEnabled, aiJSON, aiMocked, AI_MOCK_NOTE } from '../lib/ai.js'
import { runReferenceStyle } from './reference-style.js'
import { runAuthorQueries } from './author-queries.js'
import { getStyleManual } from '../lib/style-manuals.js'

const PANDOC_URL = process.env.PANDOC_SERVICE_URL ?? 'http://localhost:5005'
const LT_URL     = process.env.LANGUAGETOOL_URL   ?? 'http://localhost:8082'
// LanguageTool caps request size; chunk long manuscripts.
const LT_CHUNK   = 40_000
// Full-length chunks can take minutes on cold/busy LT instances.
const LT_TIMEOUT = Number(process.env.LANGUAGETOOL_TIMEOUT_MS ?? 120_000)
// Bound the LLM pass to keep token cost predictable.
const AI_MAX_CHARS = 60_000

interface LtMatch {
  message: string
  offset: number
  length: number
  replacements: Array<{ value: string }>
  rule: { id: string; description: string; issueType: string; category?: { id: string } }
  context: { text: string; offset: number; length: number }
}

interface AiEdit {
  location: string
  original: string
  suggestion: string
  rule: string
  severity: 'required' | 'recommended'
}

export async function extractText(minioKey: string, inputFormat: string): Promise<string> {
  const input = await downloadFromMinio(minioKey)
  // Markdown/LaTeX sources are already text.
  if (inputFormat === 'markdown' || inputFormat === 'latex') return input.toString('utf-8')

  const res = await fetch(`${PANDOC_URL}/convert`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      inputFormat,
      outputFormat: 'markdown',
      content: input.toString('base64'),
    }),
  })
  if (!res.ok) throw new Error(`Pandoc text extraction failed: ${await res.text()}`)
  const json = await res.json() as { content: string }
  return Buffer.from(json.content, 'base64').toString('utf-8')
}

// Exported for unit tests (chunk offset re-basing).
export async function runLanguageTool(
  text: string,
  language: string,
  enabledRules: string[],
  disabledRules: string[],
): Promise<LtMatch[]> {
  const matches: LtMatch[] = []
  for (let start = 0; start < text.length; start += LT_CHUNK) {
    const chunk = text.slice(start, start + LT_CHUNK)
    const params = new URLSearchParams({ language, text: chunk })
    if (enabledRules.length)  params.set('enabledRules',  enabledRules.join(','))
    if (disabledRules.length) params.set('disabledRules', disabledRules.join(','))

    const res = await fetch(`${LT_URL}/v2/check`, {
      method:  'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body:    params,
      signal:  AbortSignal.timeout(LT_TIMEOUT),
    })
    if (!res.ok) throw new Error(`LanguageTool returned ${res.status}`)
    const data = await res.json() as { matches: LtMatch[] }
    // Re-base offsets to the full document.
    for (const m of data.matches) matches.push({ ...m, offset: m.offset + start })
  }
  return matches
}

// ── OBS-11: only prose goes to LanguageTool ─────────────
// The extracted text is Markdown (or LaTeX): maths, table rules, code and
// link targets are not sentences, and LanguageTool flagged them by the
// dozen ("repeated whitespace", "\varepsilon"). They are blanked out with
// spaces, so offsets still point into the original text, and any finding
// that touches a blanked span is dropped.
const NON_PROSE: RegExp[] = [
  /\$\$[\s\S]*?\$\$/g,                       // display maths
  /\\\[[\s\S]*?\\\]/g, /\\\([\s\S]*?\\\)/g,  // \[ … \]  \( … \)
  /\\begin\{(equation|align|gather|multline|eqnarray|math|displaymath|tabular|table|figure)\*?\}[\s\S]*?\\end\{\1\*?\}/g,
  /(?<![\\$\w])\$(?!\s)[^$\n]{1,400}?(?<!\s)\$(?![\w$])/g, // inline $…$ (not "$5 and $6")
  /```[\s\S]*?```/g, /`[^`\n]+`/g,          // code
  /^[ \t]*[|+].*$/gm,                        // pipe and grid table rows
  /^[ \t]*[-=:+ ]{3,}[ \t]*$/gm,             // table rules, horizontal rules
  /\]\([^)\s]*(?:\s+"[^"]*")?\)/g,           // link and image targets
  /\{[#.][^}\n]*\}/g,                        // {#fig:1 .class} attributes
  /<[^>\n]+>/g,                              // raw HTML tags
  /\\[a-zA-Z]+\*?/g,                         // stray LaTeX commands
]

export function maskNonProse(text: string): { text: string; masked: Uint8Array } {
  const masked = new Uint8Array(text.length)
  for (const re of NON_PROSE) {
    for (const m of text.matchAll(re)) masked.fill(1, m.index!, m.index! + m[0].length)
  }
  let out = ''
  for (let i = 0; i < text.length; i++) out += masked[i] && text[i] !== '\n' ? ' ' : text[i]
  return { text: out, masked }
}

/** Findings worth a copy editor's time: none on a blanked span or right
 *  beside one, and no spelling flag on a capitalised term the author uses
 *  more than once ("Kharif" is a season, not a typo for "Sharif"). */
export function proseFindings<M extends { offset: number; length: number; rule: { issueType: string } }>(
  original: string, masked: Uint8Array, matches: M[],
): M[] {
  const counts = new Map<string, number>()
  for (const w of original.match(/\p{Lu}[\p{L}\p{M}'-]+/gu) ?? []) counts.set(w, (counts.get(w) ?? 0) + 1)
  return matches.filter(m => {
    for (let i = Math.max(0, m.offset - 1); i < Math.min(masked.length, m.offset + m.length + 1); i++) if (masked[i]) return false
    if (m.rule.issueType === 'misspelling') {
      const word = original.slice(m.offset, m.offset + m.length)
      if (/^\p{Lu}/u.test(word) && (counts.get(word) ?? 0) > 1) return false
    }
    return true
  })
}

async function runAiCopyedit(
  text: string,
  manualLabel: string,
  aiGuidance: string,
  houseRules: string[],
): Promise<AiEdit[]> {
  const clipped = text.length > AI_MAX_CHARS
  const body = clipped ? text.slice(0, AI_MAX_CHARS) : text

  const system =
    `You are a professional scholarly copyeditor applying ${manualLabel}. ` +
    aiGuidance +
    (houseRules.length
      ? ` Additionally, enforce these in-house rules, which OVERRIDE the manual ` +
        `when they conflict: ${houseRules.map((r, i) => `(${i + 1}) ${r}`).join(' ')}`
      : '') +
    ' Only flag genuine style/mechanics issues the manual mandates — do not rewrite ' +
    'for taste, and never alter technical meaning, data, quotations, or citations content.'

  const prompt =
    `Copyedit the manuscript text below. Return a JSON array (max 60 items) of edits, ` +
    `each: {"location": "<±6 words of surrounding context>", "original": "<exact text ` +
    `to change>", "suggestion": "<replacement>", "rule": "<which ${manualLabel} rule>", ` +
    `"severity": "required"|"recommended"}. An empty array is a valid answer.` +
    `\n\n--- MANUSCRIPT ---\n${body}`

  const edits = await aiJSON<AiEdit[]>(prompt, { system, maxTokens: 8192, mock: [] })
  return Array.isArray(edits) ? edits.filter((e) => e && e.original && e.suggestion) : []
}

export async function copyeditProcessor(job: Job) {
  if (job.data?.type === 'REFERENCE_STYLE') return runReferenceStyle(ReferenceStyleJobSchema.parse(job.data))
  if (job.data?.type === 'AUTHOR_QUERIES') {
    const q = AuthorQueriesJobSchema.parse(job.data)
    return runAuthorQueries(q.submissionId, q.copyEditId)
  }
  const d = CopyEditJobSchema.parse(job.data)

  // Resolve the effective profile: explicit StyleProfile row wins over the
  // manual named inline on the job.
  let manual = d.styleManual
  let cslStyle = d.cslStyle
  let houseRules = d.houseRules
  if (d.styleProfileId) {
    const profile = await prisma.styleProfile.findUnique({ where: { id: d.styleProfileId } })
    if (profile) {
      manual = profile.manual as typeof manual
      cslStyle = profile.cslStyle
      houseRules = [...profile.houseRules, ...d.houseRules]
    }
  }
  const cfg = getStyleManual(manual)

  const target = await prisma.submission.findUniqueOrThrow({ where: { id: d.submissionId }, select: { tenantId: true } })

  try {
    // The Style-Manual Engine runs through the tool contract (X2): its
    // answer is { suggestions, report, confidence }, recorded as a ToolRun.
    // The report is also kept on the assignment, which the copy editor's
    // screen reads.
    const result = await runThroughContract(builtinTool('style-manual')!, { submissionId: d.submissionId, tenantId: target.tenantId }, async () => {
      const report = await analyseStyle(d, manual, cfg, houseRules, cslStyle)
      return toContract(report)
    })
    const report = result.report
    const ltCount = (report.languageTool as { matchCount?: number } | undefined)?.matchCount ?? 0

    // Persist the full report alongside the copyedit assignment, and archive a
    // copy in MinIO for audit.
    const reportKey = `copyedit-reports/${d.submissionId}/${d.copyEditId}.json`
    await uploadToMinio(reportKey, Buffer.from(JSON.stringify(report, null, 2)), 'application/json')

    await prisma.copyEdit.update({
      where: { id: d.copyEditId },
      data: {
        styleManual: manual,
        botReport: { ...report, reportKey } as Prisma.InputJsonValue,
      },
    })

    await prisma.workflowLog.create({
      data: {
        submissionId: d.submissionId,
        toStatus:     'COPY_EDITING',
        performedBy:  'SYSTEM',
        note:         `Style bot (${cfg.label}) analyzed manuscript`,
        metadata: {
          copyEditId: d.copyEditId,
          manual,
          ltMatches: ltCount,
          aiEdits: (report.ai as { editCount?: number })?.editCount ?? 0,
          suggestions: result.suggestions.length,
        } as Prisma.InputJsonValue,
      },
    })

    return { manual, ltMatches: ltCount, suggestions: result.suggestions.length, reportKey }
  } catch (err) {
    await prisma.copyEdit.update({
      where: { id: d.copyEditId },
      data:  { botReport: { status: 'error', error: String(err), manual, ranAt: new Date().toISOString() } as Prisma.InputJsonValue },
    })
    throw err
  }
}

type StyleJob = ReturnType<typeof CopyEditJobSchema.parse>

/** The analysis itself: LanguageTool mechanics, then the AI pass against
 *  the manual. Returns the report the copy editor's screen shows. */
async function analyseStyle(d: StyleJob, manual: string, cfg: ReturnType<typeof getStyleManual>, houseRules: string[], cslStyle: string): Promise<Record<string, unknown>> {
  const report: Record<string, unknown> = {
    manual,
    manualLabel: cfg.label,
    cslStyle,
    startedAt: new Date().toISOString(),
  }
  const text = await extractText(d.inputMinioKey, d.inputFormat)
  report.charCount = text.length

  // 1) Deterministic mechanics pass (LanguageTool).
  try {
    const prose = maskNonProse(text)
    const ltMatches = proseFindings(text, prose.masked, await runLanguageTool(
      prose.text,
      cfg.lt.language,
      cfg.lt.enabledRules ?? [],
      cfg.lt.disabledRules ?? [],
    ))
    report.languageTool = {
      language: cfg.lt.language,
      matchCount: ltMatches.length,
      matches: ltMatches.slice(0, 500).map((m) => ({
        message: m.message,
        offset: m.offset,
        length: m.length,
        replacements: m.replacements.slice(0, 3).map((r) => r.value),
        ruleId: m.rule.id,
        issueType: m.rule.issueType,
        context: m.context.text,
        contextOffset: m.context.offset,
        contextLength: m.context.length,
      })),
    }
  } catch (err) {
    report.languageTool = { error: String(err) }
  }

  // 2) LLM copyeditor pass (skipped cleanly when no API key configured).
  if (d.applyAi && aiEnabled()) {
    try {
      const aiEdits = await runAiCopyedit(text, cfg.label, cfg.aiGuidance, houseRules)
      report.ai = { editCount: aiEdits.length, edits: aiEdits, ...(aiMocked() ? { mock: true, note: AI_MOCK_NOTE } : {}) }
    } catch (err) {
      report.ai = { error: String(err) }
    }
  } else {
    report.ai = { skipped: true, reason: d.applyAi ? 'AI not configured' : 'disabled on job' }
  }

  report.finishedAt = new Date().toISOString()
  // Every other bot report follows the {status, ..., ranAt} convention
  // (see preflightReport/CopyEdit.botReport doc comment in schema.prisma).
  // 'partial' surfaces a sub-pass failure without treating the whole job as
  // failed � the successful half's findings are still usable.
  const hasSubError = Boolean((report.languageTool as { error?: string })?.error)
    || Boolean((report.ai as { error?: string })?.error)
  report.status = hasSubError ? 'partial' : 'done'
  report.ranAt = report.finishedAt
  return report
}

type LtOut = { message: string; replacements: string[]; ruleId: string; issueType: string; context: string; contextOffset?: number; contextLength?: number }

/** The report in the contract's shape. Every finding becomes a suggestion
 *  for the copy editor; none is applied. Confidence reflects how much of the
 *  check ran: both passes 0.8, mechanics only 0.6, a pass failed 0.4. */
export function toContract(report: Record<string, unknown>): ToolResult {
  const lt = (report.languageTool as { matches?: LtOut[]; error?: string } | undefined) ?? {}
  const ai = (report.ai as { edits?: AiEdit[]; error?: string; skipped?: boolean } | undefined) ?? {}
  const cut = (s: string, n: number) => (s.length > n ? s.slice(0, n) : s)
  const suggestions: ToolSuggestion[] = [
    ...(ai.edits ?? []).map(e => ({
      location: cut(e.location || '', 500), original: cut(e.original || '', 5000), suggestion: cut(e.suggestion || '', 5000),
      rule: cut(e.rule || '', 200), severity: e.severity === 'required' ? 'required' as const : 'recommended' as const,
    })),
    ...(lt.matches ?? []).map(m => {
      const original = m.contextOffset !== undefined && m.contextLength !== undefined ? m.context.slice(m.contextOffset, m.contextOffset + m.contextLength) : undefined
      return {
        location: cut(m.context, 500),
        ...(original ? { original: cut(original, 5000) } : {}),
        // Without a replacement, LanguageTool's message is the suggestion.
        suggestion: cut(m.replacements[0] ? `${m.replacements[0]} (${m.message})` : m.message, 5000),
        rule: cut(m.ruleId, 200),
        severity: m.issueType === 'misspelling' || m.issueType === 'grammar' ? 'recommended' as const : 'info' as const,
      }
    }),
  ].slice(0, TOOL_MAX_SUGGESTIONS)
  const confidence = lt.error || ai.error ? 0.4 : ai.skipped ? 0.6 : 0.8
  return { suggestions, report, confidence }
}
