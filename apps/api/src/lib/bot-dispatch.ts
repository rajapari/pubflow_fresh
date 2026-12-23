// ── Stage-bot orchestrator ───────────────────────────────
// Central dispatch: whenever a submission transitions status, enqueue the
// bots that own that stage. Keeps stage automation in one place instead of
// scattering queue.add() calls across routers.
//
// Dispatch is intentionally best-effort: a bot failing to enqueue must never
// block the editorial transition itself.
import type { Queue } from 'bullmq'
import { queueMasterBuild, hasMaster } from './content-master.js'
import type { QueueName, SubmissionStatus } from '@pubflow/types'
import { QUEUES, ARTWORK_QA_ASSET_TYPES, CHECKED_ARTWORK_MIME_TYPES, MASTER_OUTPUTS, stageOf, workflowFor } from '@pubflow/types'
import { prepareBlindCopyForLatest } from './blind-review.js'
import { defaultStyleProfile } from './production-scope.js'
import { externalToolsAt, toolSwitches } from './tools.js'
import type { PrismaClient } from '@pubflow/db'

type Queues = Record<QueueName, Queue>

/** Email every active tenant user holding one of the given roles. A
 *  vendor's staff only hear about the journals outsourced to their vendor. */
export async function notifyRole(
  prisma: PrismaClient,
  queues: Queues,
  submissionId: string,
  roles: string[],
  template: 'COPYEDIT_READY' | 'PROOF_READY' | 'ARTWORK_READY' | 'TYPESETTING_READY' | 'PROOF_APPROVED' | 'ARTWORK_REPLACED',
  extra: Record<string, string> = {},
): Promise<void> {
  const sub = await prisma.submission.findUnique({
    where: { id: submissionId },
    select: { title: true, tenantId: true, publication: { select: { vendorId: true } } },
  })
  if (!sub) return
  const vendorId = sub.publication?.vendorId ?? null
  const staff = await prisma.user.findMany({
    where: {
      tenantId: sub.tenantId, role: { in: roles as any }, status: 'ACTIVE',
      OR: [{ vendorId: null }, ...(vendorId ? [{ vendorId }] : [])],
    },
    select: { email: true },
  })
  if (staff.length === 0) return
  await queues[QUEUES.NOTIFICATION].add(`stage-alert-${roles[0].toLowerCase()}`, {
    type: 'NOTIFICATION',
    to: staff.map(s => s.email),
    template,
    data: { ...extra, submissionId, title: sub.title },
  })
}

export async function dispatchStageBots(
  prisma: PrismaClient,
  queues: Queues,
  submissionId: string,
  toStatus: SubmissionStatus,
): Promise<void> {
  try {
    // Tools (X2): each runs only if switched on for the article's journal.
    const owner = await prisma.submission.findUnique({ where: { id: submissionId }, select: { tenantId: true, publicationId: true, workflowKey: true } })
    if (!owner) return
    const switchedOn = await toolSwitches(prisma, owner.tenantId, owner.publicationId)
    // Workflows (X4): a built-in tool runs only at the stages its article's
    // workflow lists it for.
    const stageBots = stageOf(workflowFor(owner.workflowKey), toStatus)?.bots ?? []
    const on = (key: string) => switchedOn(key) && stageBots.includes(key)
    // Third-party tools registered for this stage.
    for (const reg of await externalToolsAt(prisma, owner.tenantId, toStatus, switchedOn)) {
      await queues[QUEUES.TOOL].add('tool-run', { type: 'TOOL_RUN', submissionId, registrationId: reg.id })
    }

    switch (toStatus) {
      // On submission: run the format & completeness checker, then classify
      // the uploaded bundle — separate supplementary material and the
      // graphical abstract so they follow the deliverable.
      case 'SUBMITTED': {
        // Double-blind publications: make the reviewers' anonymized copy now,
        // so editors can check it before inviting anyone.
        await prepareBlindCopyForLatest(prisma, queues, submissionId)

        // Completeness first: it has no asset dependency, so it must run even
        // for create-in-editor submissions that uploaded nothing.
        if (on('completeness')) await queues[QUEUES.INTAKE].add('completeness-check', {
          type: 'COMPLETENESS',
          submissionId,
        })

        // Phase C: AI desk-triage + similarity check (both degrade to a
        // 'skipped' report when no AI key / provider is configured).
        if (on('screening')) await queues[QUEUES.EDITORIAL].add('screening', { type: 'SCREENING', submissionId })
        if (on('similarity')) await queues[QUEUES.EDITORIAL].add('similarity', { type: 'SIMILARITY', submissionId })
        if (on('references')) await queues[QUEUES.EDITORIAL].add('references', { type: 'REFERENCES', submissionId })
        if (on('integrity')) await queues[QUEUES.EDITORIAL].add('integrity', { type: 'INTEGRITY', submissionId })

        // Compliance: ethics/funding/COI plausibility, data-availability link
        // checks, and the license/copyright completeness gate.
        if (on('ethics')) await queues[QUEUES.COMPLIANCE].add('ethics', { type: 'ETHICS', submissionId })
        if (on('data-availability')) await queues[QUEUES.COMPLIANCE].add('data-availability', { type: 'DATA_AVAILABILITY', submissionId })
        if (on('license')) await queues[QUEUES.COMPLIANCE].add('license', { type: 'LICENSE', submissionId })
        if (on('permissions')) await queues[QUEUES.COMPLIANCE].add('permissions', { type: 'PERMISSIONS', submissionId })

        const assets = await prisma.asset.findMany({
          where: { submissionId },
          select: {
            id: true, minioKey: true, filename: true,
            mimeType: true, fileSizeBytes: true, uploadedById: true,
          },
        })
        if (assets.length === 0 || !on('intake-classify')) return
        await queues[QUEUES.INTAKE].add('classify-intake', {
          type: 'INTAKE',
          submissionId,
          useVision: true,
          files: assets.map((a) => ({
            assetId: a.id,
            minioKey: a.minioKey,
            filename: a.filename,
            mimeType: a.mimeType,
            sizeBytes: a.fileSizeBytes,
            uploadedById: a.uploadedById,
          })),
        })
        break
      }

      // Author resubmitted a revision: diff the reviewed version against the
      // revised version so editors/reviewers see what changed this round.
      // Reviewers can be invited from here on. Normally the copy already
      // exists (made on SUBMITTED); this covers a journal switched to
      // double-blind after the paper came in.
      case 'DESK_REVIEW':
      case 'PEER_REVIEW': {
        await prepareBlindCopyForLatest(prisma, queues, submissionId)
        break
      }

      case 'REVISED': {
        // The revised version needs its own blind copy for the next round.
        await prepareBlindCopyForLatest(prisma, queues, submissionId)
        if (on('revision-diff')) await queues[QUEUES.REVISION].add('revision-diff', {
          type: 'REVISION_DIFF',
          submissionId,
        })
        // Phase C: verify every reviewer point was addressed (uses the diff
        // the revision bot just produced, so it runs on the same transition).
        if (on('rebuttal')) await queues[QUEUES.EDITORIAL].add('rebuttal', { type: 'REBUTTAL', submissionId })
        // OBS-31: the revised text gets its own screening, similarity and
        // ethics reports; the first version's stayed on the paper.
        if (on('screening')) await queues[QUEUES.EDITORIAL].add('screening', { type: 'SCREENING', submissionId })
        if (on('similarity')) await queues[QUEUES.EDITORIAL].add('similarity', { type: 'SIMILARITY', submissionId })
        if (on('ethics')) await queues[QUEUES.COMPLIANCE].add('ethics', { type: 'ETHICS', submissionId })
        if (on('references')) await queues[QUEUES.EDITORIAL].add('references', { type: 'REFERENCES', submissionId })
        if (on('integrity')) await queues[QUEUES.EDITORIAL].add('integrity', { type: 'INTEGRITY', submissionId })
        if (on('permissions')) await queues[QUEUES.COMPLIANCE].add('permissions', { type: 'PERMISSIONS', submissionId })
        break
      }

      // Entering copyediting: alert the tenant's copy editors that a
      // manuscript is waiting for assignment.
      case 'COPY_EDITING': {
        await notifyRole(prisma, queues, submissionId, ['COPY_EDITOR'], 'COPYEDIT_READY')
        break
      }

      // Entering artwork processing: run Image QA (DPI, color mode, metadata,
      // thumbnails) over every visual asset so the artwork editor starts from
      // a validation report instead of opening each file blind.
      case 'ARTWORK_PROCESSING': {
        const images = await prisma.asset.findMany({
          where: {
            submissionId,
            assetType: { in: ARTWORK_QA_ASSET_TYPES },
            mimeType: { in: CHECKED_ARTWORK_MIME_TYPES },
          },
          select: { id: true, minioKey: true },
        })
        for (const img of on('artwork-qa') ? images : []) {
          await queues[QUEUES.IMAGE].add('artwork-qa', {
            type: 'IMAGE',
            assetId: img.id,
            submissionId,
            inputMinioKey: img.minioKey,
            tasks: ['VALIDATE_DPI', 'VALIDATE_COLORMODE', 'EXTRACT_METADATA', 'GENERATE_THUMBNAIL'],
            // Minimum dpi, colour mode and formats come from the journal's
            // production settings, read by the image bot itself.
          })
        }
        // Its own template — this used to reuse the copy-edit one, telling
        // artwork editors they'd been assigned to copy edit.
        await notifyRole(prisma, queues, submissionId, ['ARTWORK_EDITOR'], 'ARTWORK_READY')

        // Phase D: draft accessibility alt-text for assets the author left
        // blank (vision AI; skips cleanly without a key).
        const blankAlt = await prisma.asset.findMany({
          where: {
            submissionId,
            assetType: { in: ['FIGURE', 'GRAPHICAL_ABSTRACT', 'COVER'] },
            OR: [{ altText: null }, { altText: '' }],
          },
          select: { id: true },
        })
        for (const a of on('alt-text') ? blankAlt : []) {
          await queues[QUEUES.MARKETING].add('alt-text', {
            type: 'ALT_TEXT', submissionId, assetId: a.id,
          })
        }
        break
      }

      // Entering typesetting: alert typesetters. Composition itself stays a
      // human action (engine/template choice via typesetting.triggerJob).
      case 'TYPESETTING': {
        // Its own template (this used to send the copyediting one).
        await notifyRole(prisma, queues, submissionId, ['TYPESETTER'], 'TYPESETTING_READY')
        // X1: the content master and drafts made from it, on first arrival
        // only. Coming back from proofs, the master already holds the
        // corrections made to it; rebuilding from the manuscript would lose them.
        if (on('content-master') && !(await hasMaster(prisma, submissionId)))
          await queueMasterBuild(prisma, queues, submissionId, { action: 'build', generate: MASTER_OUTPUTS })
        break
      }

      // A book of parts: its master is assembled from theirs.
      case 'ASSEMBLY': {
        if (on('content-master') && !(await hasMaster(prisma, submissionId)))
          await queueMasterBuild(prisma, queues, submissionId, { action: 'build', generate: MASTER_OUTPUTS })
        break
      }

      // Entering proof review: tell the editors and proofreaders. The author
      // hears when they are given a proof round to check (proofReview.assign);
      // also emailing them here sent the same "Proof ready" several times.
      case 'PROOF_REVIEW': {
        await notifyRole(prisma, queues, submissionId, ['PROOF_READER', 'EDITOR_IN_CHIEF'], 'PROOF_READY')
        break
      }

      // Proof approved: the article is ready to publish or go into an issue.
      case 'APPROVED': {
        await notifyRole(prisma, queues, submissionId, ['EDITOR_IN_CHIEF', 'PRODUCTION_EDITOR'], 'PROOF_APPROVED')
        break
      }

      // Accepted: bill the Article Processing Charge, if the publication has
      // one configured — the bot itself checks and skips cleanly otherwise.
      case 'ACCEPTED': {
        if (on('apc-invoice')) await queues[QUEUES.APC].add('apc-invoice', { type: 'APC_INVOICE', submissionId })
        break
      }

      // Published: build the promotion kit (lay summary, social drafts, SEO
      // tags) and record archival-deposit status.
      case 'PUBLISHED': {
        if (on('promo-kit')) await queues[QUEUES.MARKETING].add('promo-kit', { type: 'PROMO_KIT', submissionId })
        if (on('archival')) await queues[QUEUES.MARKETING].add('archival', { type: 'ARCHIVAL', submissionId })
        break
      }

      default:
        break
    }
  } catch (err) {
    // Never let bot dispatch break the workflow transition.
    console.error(`[bot-dispatch] Failed for ${submissionId} → ${toStatus}:`, err)
  }
}

/**
 * Auto-run the style-manual bot when a copyeditor is assigned. Resolves the
 * publication/tenant default StyleProfile; falls back to in-house style.
 */
export async function dispatchCopyEditStyleBot(
  prisma: PrismaClient,
  queues: Queues,
  params: {
    copyEditId: string
    submissionId: string
    tenantId: string
    publicationId: string
  },
): Promise<void> {
  try {
    const manuscript = await prisma.manuscript.findFirst({
      where: { submissionId: params.submissionId, isLatest: true },
    })
    if (!manuscript) return


    const FORMAT_MAP: Record<string, 'docx' | 'markdown' | 'latex' | 'odt'> = {
      DOCX: 'docx', LATEX: 'latex', MARKDOWN: 'markdown', ODT: 'odt',
    }
    const inputFormat = FORMAT_MAP[manuscript.format]
    if (!inputFormat) return // PDF/RTF/ZIP manuscripts: bot can't analyze these

    const profile = await defaultStyleProfile(prisma, params.tenantId, params.publicationId)
    const switchedOn = await toolSwitches(prisma, params.tenantId, params.publicationId)
    const owner = await prisma.submission.findUnique({ where: { id: params.submissionId }, select: { workflowKey: true } })
    const stageBots = stageOf(workflowFor(owner?.workflowKey), 'COPY_EDITING')?.bots ?? []
    const on = (key: string) => switchedOn(key) && stageBots.includes(key)

    if (on('style-manual')) await queues[QUEUES.COPYEDIT].add('style-bot', {
      type: 'COPYEDIT',
      submissionId: params.submissionId,
      copyEditId: params.copyEditId,
      inputMinioKey: manuscript.minioKey,
      inputFormat,
      styleProfileId: profile?.id,
      styleManual: profile?.manual ?? 'INHOUSE',
      cslStyle: profile?.cslStyle ?? 'apa',
      houseRules: [],
      applyAi: true,
    })
    if (on('reference-style')) await queues[QUEUES.COPYEDIT].add('reference-style', {
      type: 'REFERENCE_STYLE',
      submissionId: params.submissionId,
      copyEditId: params.copyEditId,
      inputMinioKey: manuscript.minioKey,
      inputFormat,
      cslStyle: profile?.cslStyle ?? 'apa',
    })
    if (on('author-queries')) await queues[QUEUES.COPYEDIT].add('author-queries', {
      type: 'AUTHOR_QUERIES', submissionId: params.submissionId, copyEditId: params.copyEditId,
    })
  } catch (err) {
    console.error(`[bot-dispatch] Copyedit style bot failed for ${params.copyEditId}:`, err)
  }
}
