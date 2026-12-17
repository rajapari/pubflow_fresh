// ── Editorial-intelligence bots (Phase C) ────────────────
// One processor, routed on data.type:
//   SCREENING  — desk-triage advisory: scope fit vs the publication's aims,
//                quality red flags, paper-mill signals. Never auto-rejects.
//   REBUTTAL   — after resubmission: map each reviewer point to the revision,
//                list what remains unaddressed.
//   SIMILARITY — plagiarism-check adapter; runs only when a provider is
//                configured (COPYLEAKS_API_KEY), otherwise records 'skipped'.
//   REFERENCES — Crossref check of the reference list (./references.ts).
//   INTEGRITY  — signs of manipulation in text and pictures (./integrity.ts).
//   REVIEW_QUALITY — thin or problematic reviews (./review-quality.ts).
//   ANONYMIZE  — blind-review copy of a manuscript version (./anonymize.ts).
// Every report is advisory, stored on the Submission in preflightReport shape
// ({ status, ..., ranAt }); AI paths degrade to 'skipped' without a key.
import type { Job } from 'bullmq'
import type { Prisma } from '@pubflow/db'
import { randomBytes, randomUUID, createHash } from 'node:crypto'
import { EditorialJobSchema, adapterBlocked, adapterMode, runIntegration, similarityMock } from '@pubflow/types'
import { prisma } from '../lib/prisma.js'
import { aiEnabled, aiJSON, aiMocked, AI_MOCK_NOTE } from '../lib/ai.js'
import { downloadFromMinio } from '../lib/storage.js'
import { copyleaksEnabled, submitScan } from '../lib/copyleaks.js'
import { runAnonymize } from './anonymize.js'
import { runReferences } from './references.js'
import { runIntegrity } from './integrity.js'
import { runReviewQuality } from './review-quality.js'

type Report = Record<string, unknown>

async function saveReport(
  submissionId: string,
  field: 'screeningReport' | 'rebuttalReport' | 'similarityReport' | 'referenceReport' | 'integrityReport',
  report: Report,
  note: string,
) {
  const stamped = { ...report, ranAt: new Date().toISOString() }
  await prisma.submission.update({
    where: { id: submissionId },
    data: { [field]: stamped as Prisma.InputJsonValue },
  })
  const sub = await prisma.submission.findUniqueOrThrow({
    where: { id: submissionId }, select: { status: true },
  })
  await prisma.workflowLog.create({
    data: {
      submissionId,
      toStatus: sub.status,
      performedBy: 'SYSTEM',
      note,
      metadata: stamped as Prisma.InputJsonValue,
    },
  })
  return stamped
}

// ── SCREENING ────────────────────────────────────────────

interface ScreeningResult {
  scopeFit: 'in-scope' | 'borderline' | 'out-of-scope'
  scopeReason: string
  qualityFlags: string[]
  integrityFlags: string[]
  recommendation: 'proceed' | 'scrutinize' | 'consider-desk-reject'
}

async function runScreening(submissionId: string): Promise<Report> {
  const sub = await prisma.submission.findUniqueOrThrow({
    where: { id: submissionId },
    select: {
      title: true, abstract: true, keywords: true, coAuthors: true,
      author: { select: { affiliation: true } },
      publication: { select: { title: true, description: true, submissionGuidelines: true } },
    },
  })

  if (!aiEnabled()) {
    return { status: 'skipped', reason: 'AI not configured — screening requires an Anthropic API key' }
  }

  const system =
    'You are a desk-review triage assistant for a scholarly journal. You advise ' +
    'a human editor; you never decide. Be specific and conservative — flag only ' +
    'what the provided material actually supports.'
  const prompt =
    `Journal: "${sub.publication.title}". Aims & scope: ${sub.publication.description ?? '(none provided)'}\n` +
    (sub.publication.submissionGuidelines ? `Guidelines: ${sub.publication.submissionGuidelines}\n` : '') +
    `\nSubmission title: ${sub.title}\nKeywords: ${sub.keywords.join(', ')}\n` +
    `Abstract: ${sub.abstract ?? '(no abstract)'}\n` +
    `Author count: ${1 + (Array.isArray(sub.coAuthors) ? sub.coAuthors.length : 0)}\n\n` +
    `Assess: (1) scope fit; (2) quality red flags visible from title/abstract ` +
    `(vague claims, missing methods signal, salami-slicing); (3) integrity signals ` +
    `(paper-mill phrasing, tortured phrases, unrelated-author patterns). JSON shape: ` +
    `{"scopeFit":"in-scope"|"borderline"|"out-of-scope","scopeReason":string,` +
    `"qualityFlags":string[],"integrityFlags":string[],` +
    `"recommendation":"proceed"|"scrutinize"|"consider-desk-reject"}`

  try {
    const r = await aiJSON<ScreeningResult>(prompt, {
      system, maxTokens: 1024,
      mock: { scopeFit: 'borderline', scopeReason: AI_MOCK_NOTE, qualityFlags: [], integrityFlags: [], recommendation: 'scrutinize' },
    })
    return { status: 'done', ...r, ...(aiMocked() ? { mock: true } : {}) }
  } catch (err) {
    return { status: 'error', error: String(err) }
  }
}

// ── REBUTTAL COVERAGE ────────────────────────────────────

interface RebuttalResult {
  points: Array<{ reviewer: number; point: string; addressed: 'yes' | 'partly' | 'no'; evidence: string }>
  unaddressedCount: number
  summary: string
}

async function runRebuttal(submissionId: string): Promise<Report> {
  const sub = await prisma.submission.findUniqueOrThrow({
    where: { id: submissionId },
    select: { title: true, revisionRound: true },
  })
  const reviews = await prisma.review.findMany({
    where: { submissionId, status: 'SUBMITTED', comments: { not: null } },
    orderBy: { submittedAt: 'asc' },
    select: { comments: true, round: true },
  })
  if (reviews.length === 0) {
    return { status: 'skipped', reason: 'No completed reviews with comments to check against' }
  }

  // The revision bot logs a paragraph-level diff on resubmission; reuse it as
  // the "what changed" evidence when present.
  const diffLog = await prisma.workflowLog.findFirst({
    where: { submissionId, note: { contains: 'Revision diff' } },
    orderBy: { createdAt: 'desc' },
  })

  if (!aiEnabled()) {
    return {
      status: 'skipped',
      reason: 'AI not configured — coverage mapping requires an Anthropic API key',
      reviewCount: reviews.length,
    }
  }

  const system =
    'You verify whether an author revision addresses peer-review comments. ' +
    'You advise the handling editor; be strict about evidence — if the diff ' +
    'shows no related change, the point is not addressed.'
  const diffSummary = diffLog ? JSON.stringify(diffLog.metadata).slice(0, 20_000) : '(no diff available)'
  const prompt =
    `Manuscript: "${sub.title}" (revision round ${sub.revisionRound}).\n\n` +
    reviews.map((r, i) => `--- Reviewer ${i + 1} (round ${r.round}) ---\n${r.comments}`).join('\n\n') +
    `\n\n--- Paragraph-level diff of the revision ---\n${diffSummary}\n\n` +
    `Extract each distinct actionable reviewer point (max 20) and judge coverage. ` +
    `JSON: {"points":[{"reviewer":n,"point":string,"addressed":"yes"|"partly"|"no",` +
    `"evidence":string}],"unaddressedCount":n,"summary":string}`

  try {
    const r = await aiJSON<RebuttalResult>(prompt, {
      system, maxTokens: 4096,
      mock: { points: [], unaddressedCount: 0, summary: `${AI_MOCK_NOTE} No reviewer points were checked.` },
    })
    return { status: 'done', ...r, ...(aiMocked() ? { mock: true } : {}) }
  } catch (err) {
    return { status: 'error', error: String(err) }
  }
}

// ── SIMILARITY (provider adapter) ────────────────────────

async function runSimilarity(submissionId: string): Promise<Report> {
  // Adapter layer (X3): Copyleaks' real service, its sandbox, or the local
  // mock with fixed scores; iThenticate/Crossref Similarity Check slot in the
  // same way. When it is off (no keys on a live site) the bot records
  // exactly why it did not run instead of failing the pipeline.
  const owner = await prisma.submission.findUnique({ where: { id: submissionId }, select: { tenantId: true, tenant: { select: { slug: true } } } })
  const mode = adapterMode('similarity', { tenantSlug: owner?.tenant.slug, configured: copyleaksEnabled() })
  if (mode === 'off') {
    return {
      status: 'skipped',
      reason: 'No similarity provider configured (set COPYLEAKS_API_KEY and COPYLEAKS_EMAIL)',
      provider: null,
    }
  }
  const call = { service: 'similarity' as const, operation: 'scan', tenantId: owner?.tenantId ?? null, subject: { type: 'submission' as const, id: submissionId } }

  if (mode === 'mock') {
    const manuscript = await prisma.manuscript.findFirst({ where: { submissionId, isLatest: true }, orderBy: { uploadedAt: 'desc' } })
    if (!manuscript) return { status: 'skipped', reason: 'No manuscript uploaded yet', provider: 'mock' }
    const content = await downloadFromMinio(manuscript.minioKey)
    const scanId = randomUUID()
    const r = await runIntegration(prisma, {
      ...call, adapter: { configured: false }, request: { scanId, format: manuscript.format },
      ref: s => s.scanId, summary: s => ({ aggregatedScore: s.score.aggregatedScore }),
    }, { mock: () => similarityMock.scan(content, scanId) })
    if (!r.ok) return { status: 'error', provider: 'mock', error: r.mode === 'off' ? 'off' : r.error }
    return {
      status: 'done', provider: 'mock', mock: true, scanId,
      reason: 'Mock result with fixed scores: no real similarity check was run',
      score: r.result.score, matches: r.result.matches,
    }
  }

  const apiUrl = process.env.API_URL ?? 'http://localhost:3001'
  const blocked = adapterBlocked('similarity', mode)
  if (blocked) return { status: 'skipped', reason: blocked, provider: 'copyleaks' }

  const manuscript = await prisma.manuscript.findFirst({
    where: { submissionId, isLatest: true },
    orderBy: { uploadedAt: 'desc' },
  })
  if (!manuscript) {
    return { status: 'skipped', reason: 'No manuscript uploaded yet', provider: 'copyleaks' }
  }

  // Copyleaks doesn't sign its webhook callbacks, so the URL-embedded token
  // is the only thing standing between "genuine result" and "anyone who can
  // guess the URL can fabricate a clean plagiarism report for their own
  // submission." Only the SHA-256 hash is persisted — the raw token exists
  // only in the URL handed to Copyleaks, never in a field authors/editors
  // can read back through the app, so leaking similarityReport can't be
  // used to forge a completion callback.
  const token = randomBytes(24).toString('hex')
  const tokenHash = createHash('sha256').update(token).digest('hex')
  // Unique per submit attempt (not just per submission) so a resubmit after
  // an earlier scan can't collide with the still-in-flight one. Copyleaks
  // caps the id at 36 characters; `${submissionId}-${Date.now()}` was 50
  // and every scan was rejected before it ever started. scanId itself
  // doesn't need to encode the submission — webhookBaseUrl already embeds
  // submissionId and its own token — so a bare UUID (exactly 36 chars,
  // already unique) is both correct and the simplest fix.
  const scanId = randomUUID()
  const webhookBaseUrl = `${apiUrl}/webhooks/copyleaks/${submissionId}/${token}`

  let content: Buffer
  try {
    content = await downloadFromMinio(manuscript.minioKey)
  } catch (err) {
    return { status: 'error', provider: 'copyleaks', error: String(err) }
  }
  // Results arrive later at the webhook; this records the submission.
  const r = await runIntegration(prisma, {
    ...call, adapter: { tenantSlug: owner?.tenant.slug, configured: true },
    request: { scanId, format: manuscript.format }, ref: () => scanId,
  }, {
    sandbox: () => submitScan({ scanId, content, format: manuscript.format, webhookBaseUrl, sandbox: true }),
    live: () => submitScan({ scanId, content, format: manuscript.format, webhookBaseUrl, sandbox: false }),
  })
  if (!r.ok) return { status: 'error', provider: 'copyleaks', error: r.mode === 'off' ? 'off' : `Error: ${r.error}` }
  return {
    status: 'pending',
    provider: 'copyleaks',
    ...(r.mode === 'sandbox' ? { sandbox: true } : {}),
    scanId,
    tokenHash,
    submittedAt: new Date().toISOString(),
  }
}

// ── Router ───────────────────────────────────────────────

export async function editorialProcessor(job: Job) {
  const d = EditorialJobSchema.parse(job.data)

  // Jobs can outlive their submission — a deleted draft, a queue backlog
  // surviving a database reset (observed live: leftover jobs from a prior
  // session replaying against a reset DB). Skip quietly instead of letting
  // every run* function below throw Prisma's raw P2025 part-way through,
  // which BullMQ then logs as a failed job with a four-line stack trace
  // that reads like a real bug. Harmless either way; this just makes the
  // log say what's actually happening.
  const exists = await prisma.submission.findUnique({ where: { id: d.submissionId }, select: { id: true } })
  if (!exists) {
    console.log(`[editorial] Skipping ${d.type} — submission ${d.submissionId} no longer exists`)
    return { skipped: true, reason: 'submission not found' }
  }

  switch (d.type) {
    case 'SCREENING':
      return saveReport(d.submissionId, 'screeningReport',
        await runScreening(d.submissionId), 'AI screening triage')
    case 'REBUTTAL':
      return saveReport(d.submissionId, 'rebuttalReport',
        await runRebuttal(d.submissionId), 'Rebuttal coverage check')
    case 'SIMILARITY':
      return saveReport(d.submissionId, 'similarityReport',
        await runSimilarity(d.submissionId), 'Similarity check')
    case 'REFERENCES':
      return saveReport(d.submissionId, 'referenceReport',
        await runReferences(d.submissionId), 'Reference check')
    case 'INTEGRITY':
      return saveReport(d.submissionId, 'integrityReport',
        await runIntegrity(d.submissionId), 'Integrity screening')
    case 'REVIEW_QUALITY':
      return runReviewQuality(d.reviewId)
    case 'ANONYMIZE':
      return runAnonymize(d.submissionId, d.manuscriptId, d.force)
  }
}
