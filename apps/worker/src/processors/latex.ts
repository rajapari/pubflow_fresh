import type { Job } from 'bullmq'
import type { Prisma } from '@pubflow/db'
import { LatexJobSchema, QUEUES } from '@pubflow/types'
import { Queue } from 'bullmq'
import { prisma } from '../lib/prisma.js'
import { downloadFromMinio, uploadToMinio } from '../lib/storage.js'
import { getConnection } from '../lib/redis-connection.js'
import { queueOutputChecks } from './output-checks.js'
import { settingsForSubmission, safeFontName } from '../lib/production-settings.js'
import { resourcesFor } from './pandoc.js'
import { convertToLatex, serviceError, type BodyFont } from '../lib/latex-source.js'

const preflightQueue = new Queue(QUEUES.PREFLIGHT, { connection: getConnection() })

export async function latexProcessor(job: Job) {
  const d = LatexJobSchema.parse(job.data)
  await prisma.output.update({ where: { id: d.outputId }, data: { status: 'PROCESSING', jobId: job.id } })
  try {
    const input = await downloadFromMinio(d.inputMinioKey)

    // Ported publisher template (.cls) rides along as a compile resource.
    const resources: Record<string, string> = {}
    if (d.templateMinioKey) {
      const cls = await downloadFromMinio(d.templateMinioKey)
      const clsName = `${d.templateClassName ?? 'pubflowtemplate'}.cls`
      resources[clsName] = cls.toString('base64')
    }

    // Publisher fonts: with a layout template every font the journal has is
    // available (the .cls may load any of them by file name); without one,
    // only the house body font chosen in Typography.
    const prod = await settingsForSubmission(d.submissionId)
    const typo = prod.settings.typography
    const fonts = await prisma.setupFile.findMany({
      where: {
        kind: 'FONT',
        OR: [{ publicationId: prod.publicationId }, ...(prod.publisherId ? [{ publisherId: prod.publisherId }] : [])],
        ...(d.templateMinioKey ? {} : { id: { in: [typo.bodyRegular, typo.bodyBold, typo.bodyItalic, typo.bodyBoldItalic].filter((x): x is string => !!x) } }),
      },
      select: { id: true, filename: true, minioKey: true },
    })
    const fontName = new Map(fonts.map(f => [f.id, safeFontName(f.filename)]))
    for (const f of fonts) resources[fontName.get(f.id)!] = (await downloadFromMinio(f.minioKey)).toString('base64')
    const bodyFont: BodyFont | null = typo.bodyRegular && fontName.has(typo.bodyRegular)
      ? {
          regular: fontName.get(typo.bodyRegular)!,
          bold: typo.bodyBold ? fontName.get(typo.bodyBold) : undefined,
          italic: typo.bodyItalic ? fontName.get(typo.bodyItalic) : undefined,
          boldItalic: typo.bodyBoldItalic ? fontName.get(typo.bodyBoldItalic) : undefined,
        }
      : null

    const payload: Record<string, unknown> = {
      engine: d.engine,
      documentClass: d.documentClass,
      passes: d.passes,
      resources,
    }
    if (d.inputFormat === 'zip' || d.inputFormat === '7z') {
      payload['archive'] = input.toString('base64')
      payload['archiveName'] = `bundle.${d.inputFormat}`
    } else if (d.inputFormat === 'latex') {
      payload['source'] = input.toString('utf-8')
    } else {
      // A content master (X1) brings its images along.
      const masterMedia = await resourcesFor(d.resourceKeys)
      Object.assign(resources, masterMedia)
      const converted = await convertToLatex(input, d.inputFormat, d.documentClass, bodyFont, masterMedia)
      payload['source'] = converted.source
      // MULTILINGUAL_PREAMBLE needs LuaLaTeX (luaotfload fallbacks, babel
      // onchar, HarfBuzz shaping). An author's own .tex/.zip keeps the
      // engine it was written for.
      payload['engine'] = 'lualatex'
      Object.assign(resources, converted.media)
    }
    const engine = payload['engine'] as string

    const res = await fetch(`${process.env.LATEX_SERVICE_URL ?? 'http://localhost:5001'}/compile`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })
    if (!res.ok) throw await serviceError(res)
    const raw = await res.json() as {
      pdf: string
      logs?: string
      errors?: string[]
      warnings?: string[]
      metadata?: Record<string, unknown>
    }
    // Older service builds return only {pdf, size} — normalize.
    const result = { ...raw, logs: raw.logs ?? '', errors: raw.errors ?? [], warnings: raw.warnings ?? [] }

    const pdf = Buffer.from(result.pdf ?? '', 'base64')
    // Never record an empty file as a COMPLETED typeset output.
    if (pdf.length === 0) throw new Error('The LaTeX service returned an empty PDF')
    const outputKey = `outputs/${d.submissionId}/submission_${d.outputId}.pdf`
    await uploadToMinio(outputKey, pdf, 'application/pdf')

    const updatedOutput = await prisma.output.update({
      where: { id: d.outputId },
      data: {
        status: result.errors.length ? 'FAILED' : 'COMPLETED',
        minioKey: outputKey,
        fileSizeBytes: pdf.length,
        generatedAt: new Date(),
        errorMessage: result.errors.length ? result.errors.join('\n') : null,
      },
    })

    // Everything below is a best-effort follow-up to a compile that already
    // succeeded (or cleanly failed and was already recorded above) — a
    // hiccup here (e.g. a Redis blip enqueuing preflight) must not fall into
    // the outer catch and flip the just-recorded Output status back to
    // FAILED, erasing the fact the PDF actually compiled.
    try {
      // PDF/X pre-press gate — only for print PDFs, only once compilation
      // actually succeeded. submission.advanceStatus reads the report back
      // before allowing the move into PROOF_REVIEW.
      if (!result.errors.length && updatedOutput.format === 'PDF_PRINT') {
        await preflightQueue.add('preflight', {
          type: 'PREFLIGHT',
          submissionId: d.submissionId,
          outputId: d.outputId,
          inputMinioKey: outputKey,
        })
      }
      if (!result.errors.length)
        await queueOutputChecks(preflightQueue, { submissionId: d.submissionId, outputId: d.outputId, inputMinioKey: outputKey, kind: 'pdf', compileLog: result.logs })

      // Log workflow state change
      await prisma.workflowLog.create({
        data: {
          submissionId: d.submissionId,
          toStatus: result.errors.length ? 'TYPESETTING' : 'PROOF_REVIEW',
          performedBy: 'SYSTEM',
          // Missing glyphs don't fail a compile, so the PDF is kept — but the
          // workflow history must say characters were dropped, not just "OK".
          note: `LaTeX ${engine} compilation (${d.passes} passes, from ${d.inputFormat})` +
            (result.warnings.length ? ` — ${result.warnings.length} character(s) could not be rendered` : ''),
          metadata: {
            engine,
            inputFormat: d.inputFormat,
            passes: d.passes,
            fileSizeBytes: pdf.length,
            errorCount: result.errors.length,
            warnings: result.warnings,
            compileLogsLength: result.logs.length,
          } as Prisma.InputJsonValue,
        },
      })
    } catch (followUpErr) {
      console.error(`[latex] Post-compile follow-up failed for output ${d.outputId}:`, followUpErr)
    }

    return { outputKey, fileSizeBytes: pdf.length, errors: result.errors }
  } catch (err) {
    // The message is "<headline>\n\n<compile log>". Logs run long and their
    // fatal line is near the end, so keep the log's tail when truncating —
    // but always keep the headline first: the typesetting page previews
    // only the first ~60 characters, and keeping just the tail used to
    // show a fragment of package-loading log instead of the actual reason.
    const full = err instanceof Error ? err.message : String(err)
    const [headline, ...rest] = full.split('\n')
    const log = rest.join('\n')
    const errorMessage = log.length > 3500 ? `${headline}\n…${log.slice(-3500)}` : full
    await prisma.output.update({ where: { id: d.outputId }, data: { status: 'FAILED', errorMessage } })
    throw err
  }
}
