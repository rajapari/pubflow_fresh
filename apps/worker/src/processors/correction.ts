// ── Correction Applier Bot (Stage 10) ────────────────────────────────────────
// Consumes ACCEPTED ProofCorrection rows for a submission and applies them to
// the latest DOCX manuscript:
//   REPLACE  targetText → newText
//   DELETE   targetText → ''
//   INSERT   newText after targetText, its anchor (OBS-21), exactly as typed
// Matching happens on the concatenated visible text of each paragraph, so a
// target split across DOCX runs (<w:r>/<w:t> boundaries from formatting or
// tracked-change history) is still found. Anything the bot cannot locate
// exactly ONCE is left ACCEPTED with an explanatory note — the bot never
// guesses. An INSERT with no anchor, and MOVE/COMMENT/QUERY_ANSWER, are
// positional and always routed to manual application.
//
// Output: a new numbered manuscript version (the proofed version stays
// immutable), APPLIED flags, a WorkflowLog entry, and a notification nudge to
// re-run typesetting.
import { Job } from 'bullmq'
import { Queue } from 'bullmq'
import { CorrectionApplyJobSchema, QUEUES, masterFormat, masterKindFor, mastersOpenAt } from '@pubflow/types'
import { getConnection } from '../lib/redis-connection.js'
import { prisma } from '../lib/prisma.js'
import { downloadFromMinio, uploadToMinio } from '../lib/storage.js'
import { readZip, writeZip, crc32, encodeXml, collectTextNodes } from '../lib/docx.js'
import type { TextNode } from '../lib/docx.js'

// ── DOCX text patching ────────────────────────────────────────────────────────

/**
 * Apply one replacement to the XML. Matches targetText against the
 * concatenation of all <w:t> contents (so run boundaries don't hide it), but
 * only when it occurs exactly once — ambiguity means manual application.
 * Returns the new XML, or null when not applicable.
 */
function applyOne(xml: string, targetText: string, newText: string):
  { xml: string } | { error: 'not-found' | 'ambiguous' } {
  const nodes = collectTextNodes(xml)
  const full  = nodes.map(n => n.text).join('')

  const first = full.indexOf(targetText)
  if (first < 0) return { error: 'not-found' }
  if (full.indexOf(targetText, first + 1) >= 0) return { error: 'ambiguous' }

  // Map the flat match back onto the nodes it spans
  const end = first + targetText.length
  let cursor = 0
  const patched: Array<{ node: TextNode; newContent: string }> = []
  for (const node of nodes) {
    const nStart = cursor, nEnd = cursor + node.text.length
    cursor = nEnd
    if (nEnd <= first || nStart >= end) continue
    const cutFrom = Math.max(first - nStart, 0)
    const cutTo   = Math.min(end - nStart, node.text.length)
    // The replacement text lands in the first affected node; later nodes just
    // lose their covered span (keeps runs and their formatting intact).
    const inject = nStart <= first ? newText : ''
    patched.push({ node, newContent: node.text.slice(0, cutFrom) + inject + node.text.slice(cutTo) })
  }

  // Rebuild XML back-to-front so recorded offsets stay valid
  let out = xml
  for (const p of [...patched].reverse()) {
    // xml:space="preserve" keeps leading/trailing spaces we may have created
    const replacement = `<w:t xml:space="preserve">${encodeXml(p.newContent)}</w:t>`
    out = out.slice(0, p.node.outerStart) + replacement + out.slice(p.node.outerEnd)
  }
  return { xml: out }
}

// ── Processor ─────────────────────────────────────────────────────────────────

/** What one correction does to the text: replace `target` with
 *  `replacement`, or why it must be made by hand. */
export function correctionEdit(c: { kind: string; targetText: string | null; newText: string | null }):
  { target: string; replacement: string } | { manual: string } {
  if (c.kind === 'REPLACE' || c.kind === 'DELETE') {
    if (!c.targetText) return { manual: 'no target text recorded' }
    return { target: c.targetText, replacement: c.kind === 'DELETE' ? '' : (c.newText ?? '') }
  }
  if (c.kind === 'INSERT') {
    if (!c.targetText || !c.newText) return { manual: 'no text to insert after was recorded; apply manually' }
    return { target: c.targetText, replacement: c.targetText + c.newText }
  }
  return { manual: `${c.kind} corrections are positional; apply manually` }
}

let contentQueue: Queue | null = null

/** OBS-39: the corrected manuscript is a new version, so the content
 *  master is rebuilt from it (and the drafts made again), as for any new
 *  version once a master exists. */
async function rebuildMaster(submissionId: string, requestedById: string): Promise<void> {
  const sub = await prisma.submission.findUnique({ where: { id: submissionId }, select: { status: true, workflowKey: true } })
  const key = sub?.workflowKey ?? 'journal-article'
  const kind = masterKindFor(key)
  if (!sub || !kind || kind === 'assembled' || !mastersOpenAt(key, sub.status)) return
  const exists = await prisma.contentMaster.findFirst({ where: { submissionId, status: { in: ['QUEUED', 'PROCESSING', 'COMPLETED'] } }, select: { id: true } })
  if (!exists) return
  const row = await prisma.contentMaster.create({
    data: { submissionId, kind: masterFormat(kind), status: 'QUEUED', source: 'manuscript', note: 'Rebuilt from the corrected manuscript' },
  })
  contentQueue ??= new Queue(QUEUES.CONTENT, { connection: getConnection() })
  await contentQueue.add('content-master', {
    // OBS-40: only the master. The typesetter makes the files they want
    // from it; generating them all here left PDFs, EPUBs and HTML nobody
    // asked for.
    type: 'CONTENT', submissionId, masterId: row.id, action: 'build', generate: [], requestedById,
  }, { attempts: 2, backoff: { type: 'exponential', delay: 10_000 } })
}

export async function correctionProcessor(job: Job) {
  const data = CorrectionApplyJobSchema.parse(job.data)
  const { submissionId, requestedById } = data

  // Two "apply corrections" runs for the same submission (e.g. a double
  // click, or a retry racing the original) must not both read the same
  // isLatest manuscript and both write a new version — that clobbers one
  // run's corrections and can leave two manuscripts marked isLatest, or two
  // rows sharing a version number. pg_advisory_xact_lock serializes runs
  // for the same submission and auto-releases when the transaction ends, so
  // a second, blocked run simply re-reads state after the first commits and
  // (correctly) finds nothing left to do.
  const result = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${submissionId}))`

    const corrections = await tx.proofCorrection.findMany({
      where: { submissionId, status: 'ACCEPTED' },
      orderBy: { createdAt: 'asc' },
    })
    if (corrections.length === 0) return { applied: 0, manual: 0, skipped: 'no accepted corrections' }

    const manuscript = await tx.manuscript.findFirst({
      where: { submissionId, isLatest: true },
      orderBy: { uploadedAt: 'desc' },
    })
    if (!manuscript) throw new Error(`No manuscript for submission ${submissionId}`)

    const flagManual = async (ids: string[], reason: string) => {
      for (const id of ids) {
        const c = corrections.find(x => x.id === id)!
        await tx.proofCorrection.update({
          where: { id },
          data: { note: `${c.note ? c.note + ' — ' : ''}[bot] ${reason}` },
        })
      }
    }

    // Non-DOCX manuscripts: everything goes to manual application
    if (manuscript.format !== 'DOCX') {
      await flagManual(corrections.map(c => c.id), `manuscript is ${manuscript.format}; apply manually`)
      return { applied: 0, manual: corrections.length }
    }

    const docxBuf  = await downloadFromMinio(manuscript.minioKey)
    const entries  = readZip(docxBuf)
    const docEntry = entries.find(e => e.name === 'word/document.xml')
    if (!docEntry) throw new Error('word/document.xml missing from DOCX')

    let xml = docEntry.data.toString('utf8')
    const applied: string[] = []
    const manual: Array<{ id: string; reason: string }> = []

    for (const c of corrections) {
      const edit = correctionEdit(c)
      if ('target' in edit) {
        const result = applyOne(xml, edit.target, edit.replacement)
        if ('xml' in result) {
          xml = result.xml
          applied.push(c.id)
        } else {
          manual.push({
            id: c.id,
            reason: result.error === 'not-found'
              ? 'target text not found in the manuscript'
              : 'target text appears more than once — apply manually to the right occurrence',
          })
        }
      } else {
        manual.push({ id: c.id, reason: edit.manual })
      }
    }

    if (applied.length > 0) {
      docEntry.data = Buffer.from(xml, 'utf8')
      const newDocx = writeZip(entries)

      // New numbered version in the SAME folder as the source manuscript
      // (tenant/publisher/journal/submission tree); proofed version stays immutable.
      const filename = manuscript.minioKey.split('/').pop() ?? 'manuscript.docx'
      const dir      = manuscript.minioKey.includes('/')
        ? manuscript.minioKey.slice(0, manuscript.minioKey.lastIndexOf('/'))
        : ''
      const hash   = crc32(newDocx).toString(16).padStart(8, '0')
      const newKey = `${dir ? dir + '/' : ''}corrected-${Date.now()}-${hash}-${filename}`
      await uploadToMinio(newKey, newDocx,
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document')

      await tx.manuscript.updateMany({
        where: { submissionId, isLatest: true },
        data: { isLatest: false },
      })
      await tx.manuscript.create({
        data: {
          submissionId,
          format:        'DOCX',
          minioPath:     `s3://pubflow-files/${newKey}`,
          minioKey:      newKey,
          fileSizeBytes: newDocx.length,
          version:       manuscript.version + 1,
          isLatest:      true,
          source: 'correction', stage: 'PROOF_REVIEW',
        },
      })
      await tx.proofCorrection.updateMany({
        where: { id: { in: applied } },
        data: { status: 'APPLIED', resolvedAt: new Date() },
      })
      await tx.workflowLog.create({
        data: {
          submissionId,
          toStatus:    'TYPESETTING',
          fromStatus:  null,
          performedBy: 'SYSTEM',
          note: `Correction bot: applied ${applied.length} correction(s) as manuscript v${manuscript.version + 1}` +
                (manual.length ? `; ${manual.length} left for manual application` : '') +
                ` (requested by ${requestedById})`,
          metadata: { applied, manual },
        },
      })
    }

    if (manual.length > 0) {
      for (const m of manual) await flagManual([m.id], m.reason)
    }

    return { applied: applied.length, manual: manual.length, newVersion: applied.length > 0 ? manuscript.version + 1 : undefined }
  }, { timeout: 120_000, maxWait: 30_000 })
  if (result.newVersion) await rebuildMaster(submissionId, requestedById)
  return result
}
