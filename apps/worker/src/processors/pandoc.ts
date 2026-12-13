// ── Pandoc processor ─────────────────────────────────────
import type { Job } from 'bullmq'
import { Queue } from 'bullmq'
import type { Prisma } from '@pubflow/db'
import { PandocJobSchema, QUEUES } from '@pubflow/types'
import { prisma } from '../lib/prisma.js'
import { downloadFromMinio, uploadToMinio } from '../lib/storage.js'
import { getConnection } from '../lib/redis-connection.js'
import { queueOutputChecks } from './output-checks.js'
import { LICENSE_INFO, copyrightStatement } from '@pubflow/types'
import { settingsForSubmission } from '../lib/production-settings.js'

// JATS/EPUB outputs are validated before they may be published (Stage 11),
// same chaining pattern latex/scribus use for preflight.
const xmlvalidateQueue = new Queue(QUEUES.XMLVALIDATE, { connection: getConnection() })
const preflightQueue = new Queue(QUEUES.PREFLIGHT, { connection: getConnection() })

// Publication extras from the journal's production setup: the JATS tag
// set, the article's copyright + licence in <permissions>, and for EPUB the
// cover image (issue cover, else journal cover) and accessibility metadata.
async function publicationExtras(submissionId: string, outputFormat: string): Promise<Record<string, unknown>> {
  if (outputFormat !== 'jats' && outputFormat !== 'epub') return {}
  const prod = await settingsForSubmission(submissionId)
  const sub = await prisma.submission.findUniqueOrThrow({
    where: { id: submissionId },
    select: {
      licenseType: true, issueId: true, publishedAt: true,
      issue: { select: { year: true, publishedAt: true } },
    },
  })
  // A paper joining an issue that is already out gets this year, not the
  // year the issue's first articles appeared.
  const thisYear = new Date().getFullYear()
  const year = sub.publishedAt?.getFullYear() ?? (sub.issue?.publishedAt ? thisYear : sub.issue?.year ?? thisYear)
  const { holder, statement } = copyrightStatement(prod.settings.licence, year, prod.publisherName)
  const metadata: Record<string, unknown> = {
    copyright: { statement, year: String(year), holder },
  }
  if (sub.licenseType) {
    const info = LICENSE_INFO[sub.licenseType]
    metadata.license = {
      type: sub.licenseType === 'ALL_RIGHTS_RESERVED' ? 'restricted' : 'open-access',
      ...(info.url ? { link: info.url } : {}),
      text: info.label,
    }
  }
  if (outputFormat === 'jats') return { jatsFlavour: prod.settings.validation.jatsFlavour, metadata }

  // EPUB: issue cover first, journal cover otherwise. WebP isn't a
  // core EPUB image type, so a WebP cover is left out rather than risk an
  // invalid book.
  const cover = await prisma.setupFile.findFirst({
    where: {
      kind: 'COVER',
      OR: [...(sub.issueId ? [{ issueId: sub.issueId }] : []), { publicationId: prod.publicationId }],
    },
    orderBy: { issueId: { sort: 'asc', nulls: 'last' } },
    select: { minioKey: true, filename: true },
  })
  const ext = cover ? cover.filename.slice(cover.filename.lastIndexOf('.')).toLowerCase() : ''
  const epubCover = cover && ['.png', '.jpg', '.jpeg'].includes(ext)
    ? { ext, content: (await downloadFromMinio(cover.minioKey)).toString('base64') }
    : undefined
  return { metadata, epubAccessibility: true, ...(epubCover ? { epubCover } : {}) }
}

/** A master's images, as the service wants them: { path: base64 }. */
export async function resourcesFor(keys: Record<string, string>): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  for (const [rel, key] of Object.entries(keys)) out[rel] = (await downloadFromMinio(key)).toString('base64')
  return out
}

export async function pandocProcessor(job: Job) {
  const d = PandocJobSchema.parse(job.data)
  await prisma.output.update({ where: { id: d.outputId }, data: { status: 'PROCESSING', jobId: job.id } })
  try {
    const input = await downloadFromMinio(d.inputMinioKey)
    const fromMaster = d.inputFormat === 'jats' || d.inputFormat === 'bits'
    // The XML of a master is the master itself: nothing to convert, and
    // its front matter already comes from the record.
    if (fromMaster && d.outputFormat === 'jats')
      return await storeOutput(d, { content: input.toString('base64'), errors: [], warnings: [] }, d.inputFormat === 'bits' ? 'bits' : 'jats')
    // A master carries its licence and people already; EPUB still gets its cover.
    const extras = fromMaster && d.outputFormat !== 'epub' ? {} : await publicationExtras(d.submissionId, d.outputFormat)
    if (fromMaster && 'metadata' in extras) delete (extras as Record<string, unknown>).metadata
    const res = await fetch(`${process.env.PANDOC_SERVICE_URL ?? 'http://localhost:4000'}/convert`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        inputFormat: d.inputFormat,
        outputFormat: d.outputFormat,
        content: input.toString('base64'),
        options: d.options,
        ...extras,
        ...(Object.keys(d.resourceKeys).length ? { resources: await resourcesFor(d.resourceKeys) } : {}),
      }),
    })
    if (!res.ok) {
      // services/pandoc/server.py returns {error: ...} on failure, but this
      // used to do `throw new Error(await res.text())` — the same
      // unparsed-JSON-dump bug fixed for latex.ts's identical pattern.
      const text = await res.text()
      let message = text
      try {
        const body = JSON.parse(text) as { error?: string }
        message = body.error || text
      } catch {
        // Not JSON — fall back to the raw text.
      }
      throw new Error(message)
    }

    const result = await res.json() as {
      content: string
      errors: string[]
      warnings: string[]
      metadata: Record<string, unknown>
    }
    return await storeOutput(d, result, 'jats')
  } catch (err) {
    await prisma.output.update({ where: { id: d.outputId }, data: { status: 'FAILED', errorMessage: String(err) } })
    throw err
  }
}

async function storeOutput(
  d: ReturnType<typeof PandocJobSchema.parse>,
  result: { content: string; errors: string[]; warnings: string[] },
  xmlKind: 'jats' | 'bits',
) {
  {
    const out = Buffer.from(result.content, 'base64')
    const ext = d.outputFormat === 'jats' ? 'xml' : d.outputFormat
    const outputKey = `outputs/${d.submissionId}/submission_${d.outputId}.${ext}`

    const MIME: Record<string, string> = {
      pdf:    'application/pdf',
      epub:   'application/epub+zip',
      html:   'text/html; charset=utf-8',
      jats:   'application/xml',
      docx:   'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      bibtex: 'text/x-bibtex',
    }
    await uploadToMinio(outputKey, out, MIME[d.outputFormat] ?? 'application/octet-stream')

    const hasErrors = (result.errors ?? []).length > 0
    await prisma.output.update({
      where: { id: d.outputId },
      data: {
        status: hasErrors ? 'FAILED' : 'COMPLETED',
        minioKey: outputKey,
        fileSizeBytes: out.length,
        generatedAt: new Date(),
        errorMessage: hasErrors ? (result.errors ?? []).join('\n') : null,
      },
    })

    // Everything below is a best-effort follow-up to a conversion that
    // already succeeded (or cleanly failed and was already recorded above) —
    // a hiccup here must not fall into the outer catch and flip the
    // just-recorded Output status back to FAILED.
    try {
      // Chain Stage-11 validation for publication formats.
      if (!hasErrors && (d.outputFormat === 'jats' || d.outputFormat === 'epub')) {
        await xmlvalidateQueue.add('validate-output', {
          type: 'XMLVALIDATE',
          submissionId: d.submissionId,
          outputId: d.outputId,
          kind: d.outputFormat === 'jats' ? xmlKind : d.outputFormat,
          inputMinioKey: outputKey,
        })
      }
      if (!hasErrors && (d.outputFormat === 'html' || d.outputFormat === 'epub'))
        await queueOutputChecks(preflightQueue, { submissionId: d.submissionId, outputId: d.outputId, inputMinioKey: outputKey, kind: d.outputFormat })

      // Record the conversion against the stage the paper is actually in —
      // this used to hard-code TYPESETTING, so a draft's history showed
      // "Typesetting – Pandoc conversion" before it had even been submitted.
      const { status } = await prisma.submission.findUniqueOrThrow({
        where: { id: d.submissionId }, select: { status: true },
      })
      await prisma.workflowLog.create({
        data: {
          submissionId: d.submissionId,
          toStatus: status,
          performedBy: 'SYSTEM',
          note: `Pandoc conversion (${d.inputFormat} → ${d.outputFormat})`,
          metadata: {
            inputFormat: d.inputFormat,
            outputFormat: d.outputFormat,
            fileSizeBytes: out.length,
            citationStyle: d.options.citationStyle,
            errorCount: (result.errors ?? []).length,
            warningCount: (result.warnings ?? []).length,
          } as Prisma.InputJsonValue,
        },
      })
    } catch (followUpErr) {
      console.error(`[pandoc] Post-conversion follow-up failed for output ${d.outputId}:`, followUpErr)
    }

    return { outputKey, fileSizeBytes: out.length, errors: result.errors, warnings: result.warnings }
  }
}
