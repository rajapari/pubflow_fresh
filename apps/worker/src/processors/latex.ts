import type { Job } from 'bullmq'
import type { Prisma } from '@pubflow/db'
import { LatexJobSchema, QUEUES } from '@pubflow/types'
import { Queue, UnrecoverableError } from 'bullmq'
import { prisma } from '../lib/prisma.js'
import { downloadFromMinio, uploadToMinio } from '../lib/storage.js'
import { getConnection } from '../lib/redis-connection.js'
import { queueOutputChecks } from './output-checks.js'
import { settingsForSubmission, safeFontName } from '../lib/production-settings.js'
import { resourcesFor } from './pandoc.js'

const preflightQueue = new Queue(QUEUES.PREFLIGHT, { connection: getConnection() })

// Both services return a JSON body ({error, log?}) on failure; surface that
// instead of the raw, unparsed JSON string. A 4xx, or a compile failure that
// came back with a compiler log, will fail identically every time — those
// skip BullMQ's retries (3 attempts with backoff turned one bad manuscript
// into a two-minute wait). A crash or timeout with no log may be transient.
export async function serviceError(res: Response): Promise<Error> {
  const text = await res.text()
  let message = text
  let deterministic = res.status >= 400 && res.status < 500
  try {
    const body = JSON.parse(text) as { error?: string; log?: string }
    message = [body.error, body.log].filter(Boolean).join('\n\n') || text
    if (body.log) deterministic = true
  } catch {
    // Not JSON (a proxy/5xx page, etc.) — fall back to the raw text.
  }
  return deterministic ? new UnrecoverableError(message) : new Error(message)
}

// Added to every Word/ODT/Markdown → LaTeX conversion, compiled with
// LuaLaTeX. Pandoc's default font (Latin Modern) has no Tamil, Devanagari,
// Arabic, Chinese or Greek glyphs, and TeX silently drops characters it
// can't draw — so without this a multilingual paper "compiled" with those
// paragraphs simply missing. babel's onchar mode picks the script (font and
// text direction, for Arabic) from the characters themselves; the fallback
// chain covers maths symbols and emoji in running text. The fonts are
// installed in services/latex/Dockerfile.
export const MULTILINGUAL_PREAMBLE = String.raw`
\directlua{luaotfload.add_fallback("pubflowfallback", {"DejaVuSerif:mode=harf;", "NotoColorEmoji:mode=harf;"})}
\setmainfont{Latin Modern Roman}[RawFeature={fallback=pubflowfallback}]
\usepackage[bidi=basic]{babel}
\babelprovide[import, main]{english}
\babelprovide[import, onchar=ids fonts]{tamil}
\babelprovide[import, onchar=ids fonts]{hindi}
\babelprovide[import, onchar=ids fonts]{arabic}
\babelprovide[import, onchar=ids fonts]{chinese}
\babelprovide[import, onchar=ids fonts]{greek}
\babelfont[tamil]{rm}[Renderer=HarfBuzz]{Noto Serif Tamil}
\babelfont[hindi]{rm}[Renderer=HarfBuzz]{Noto Serif Devanagari}
\babelfont[arabic]{rm}[Renderer=HarfBuzz]{Amiri}
\babelfont[chinese]{rm}{FandolSong-Regular.otf}
\babelfont[greek]{rm}{Noto Serif}
`.trim()

/** A journal's house body font (Publisher Setup › Typography) replaces
 *  Latin Modern as the main font; the fallback chain for other scripts
 *  stays. Files are compile resources in the working directory. */
export interface BodyFont { regular: string; bold?: string; italic?: string; boldItalic?: string }

export function preambleFor(bodyFont?: BodyFont | null): string {
  if (!bodyFont) return MULTILINGUAL_PREAMBLE
  const opts = [
    'Path=./',
    bodyFont.bold && `BoldFont=${bodyFont.bold}`,
    bodyFont.italic && `ItalicFont=${bodyFont.italic}`,
    bodyFont.boldItalic && `BoldItalicFont=${bodyFont.boldItalic}`,
    'RawFeature={fallback=pubflowfallback}',
  ].filter(Boolean).join(', ')
  const line = String.raw`\setmainfont{Latin Modern Roman}[RawFeature={fallback=pubflowfallback}]`
  // Function replacement: font names must never be read as `$` patterns.
  return MULTILINGUAL_PREAMBLE.replace(line, () => String.raw`\setmainfont{` + bodyFont.regular + `}[${opts}]`)
}


// Word/ODT/Markdown manuscripts aren't LaTeX — sending their raw bytes to
// the compiler is what produced "Missing \begin{document}". Convert them
// with Pandoc first; it also hands back the embedded images as separate
// files so the \includegraphics paths in its output resolve.
async function convertToLatex(input: Buffer, inputFormat: string, documentClass: string, bodyFont?: BodyFont | null, resources: Record<string, string> = {}) {
  const res = await fetch(`${process.env.PANDOC_SERVICE_URL ?? 'http://localhost:4000'}/convert`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      inputFormat,
      outputFormat: 'latex',
      content: input.toString('base64'),
      // A master's images are already files of their own (resources).
      extractMedia: !['jats', 'bits'].includes(inputFormat),
      ...(Object.keys(resources).length ? { resources } : {}),
      variables: { documentclass: documentClass, 'header-includes': preambleFor(bodyFont) },
    }),
  })
  if (!res.ok) {
    const err = await serviceError(res)
    const message = `Converting the ${inputFormat.toUpperCase()} manuscript to LaTeX failed: ${err.message}`
    throw err instanceof UnrecoverableError ? new UnrecoverableError(message) : new Error(message)
  }
  const out = await res.json() as { content: string; media?: Record<string, string> }
  const source = Buffer.from(out.content, 'base64').toString('utf-8')
  // A blank manuscript (e.g. an untouched "Create in Editor" document)
  // converts to an empty body, and LaTeX then produces no PDF at all.
  // Say so plainly instead of reporting a compiler failure.
  const body = source.split('\\begin{document}')[1]?.split('\\end{document}')[0] ?? ''
  if (!body.trim())
    throw new UnrecoverableError('The manuscript is empty — there is no text to typeset. Upload or write the full manuscript, then try again.')
  return { source, media: out.media ?? {} }
}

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
