// ── Pandoc processor ─────────────────────────────────────
import type { Job } from 'bullmq'
import { Queue } from 'bullmq'
import type { Prisma } from '@pubflow/db'
import { PandocJobSchema, QUEUES } from '@pubflow/types'
import { prisma } from '../lib/prisma.js'
import { downloadFromMinio, uploadToMinio } from '../lib/storage.js'
import { getConnection } from '../lib/redis-connection.js'

// JATS/EPUB outputs are validated before they may be published (Stage 11),
// same chaining pattern latex/scribus use for preflight.
const xmlvalidateQueue = new Queue(QUEUES.XMLVALIDATE, { connection: getConnection() })

export async function pandocProcessor(job: Job) {
  const d = PandocJobSchema.parse(job.data)
  await prisma.output.update({ where: { id: d.outputId }, data: { status: 'PROCESSING', jobId: job.id } })
  try {
    const input = await downloadFromMinio(d.inputMinioKey)
    const res = await fetch(`${process.env.PANDOC_SERVICE_URL ?? 'http://localhost:4000'}/convert`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        inputFormat: d.inputFormat,
        outputFormat: d.outputFormat,
        content: input.toString('base64'),
        options: d.options,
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
          kind: d.outputFormat,
          inputMinioKey: outputKey,
        })
      }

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
  } catch (err) {
    await prisma.output.update({ where: { id: d.outputId }, data: { status: 'FAILED', errorMessage: String(err) } })
    throw err
  }
}
