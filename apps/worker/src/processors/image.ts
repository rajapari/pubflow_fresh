import { UnrecoverableError, type Job } from 'bullmq'
import type { Prisma } from '@pubflow/db'
import { ImageJobSchema, VECTOR_MIME_TYPES, type ImageJob } from '@pubflow/types'
import { prisma } from '../lib/prisma.js'
import { downloadFromMinio, uploadToMinio } from '../lib/storage.js'
import { settingsForSubmission } from '../lib/production-settings.js'

const asRecord = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {}

// The bot measures and advises; people decide. A pass leaves the file PENDING
// for an editor, and once someone has approved it or asked for a revision
// (Asset.reviewedAt) its status is theirs: only the measurements change.
async function saveResult(
  assetId: string, minioKey: string, botStatus: 'PENDING' | 'NEEDS_REVISION' | 'REJECTED',
  mergeMetadata: (current: Record<string, unknown>) => Record<string, unknown>,
  data: Prisma.AssetUncheckedUpdateManyInput = {},
) {
  const current = await prisma.asset.findFirst({ where: { id: assetId, minioKey }, select: { metadata: true } })
  if (!current) return // deleted, or replaced by a newer upload meanwhile
  const all = { ...data, metadata: mergeMetadata(asRecord(current.metadata)) as Prisma.InputJsonValue }
  const { count } = await prisma.asset.updateMany({
    where: { id: assetId, minioKey, reviewedAt: null },
    data: { ...all, status: botStatus },
  })
  if (!count) await prisma.asset.updateMany({ where: { id: assetId, minioKey }, data: all })
}

export async function imageProcessor(job: Job) {
  const d = ImageJobSchema.parse(job.data)
  await prisma.asset.updateMany({
    where: { id: d.assetId, minioKey: d.inputMinioKey, reviewedAt: null },
    data: { status: 'PROCESSING' },
  })
  try {
    const input = await downloadFromMinio(d.inputMinioKey)
    const asset = await prisma.asset.findFirst({ where: { id: d.assetId }, select: { mimeType: true } })
    const vectorKind = asset && VECTOR_MIME_TYPES[asset.mimeType]
    if (vectorKind) return await checkVector(d, input, vectorKind)
    // Call Sharp/GIMP processing service (lightweight HTTP wrapper)
    const res = await fetch(`${process.env.IMAGE_SERVICE_URL ?? 'http://localhost:5002'}/process`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ image: input.toString('base64'), tasks: d.tasks, targetDpi: d.targetDpi, targetColorMode: d.targetColorMode }),
    })
    if (!res.ok) {
      // services/image returns {error: "Could not process image: …"}.
      const text = await res.text()
      let detail = text
      try { detail = (JSON.parse(text) as { error?: string }).error ?? text } catch { /* not JSON */ }
      throw new UnreadableImageError(detail)
    }
    const result = await res.json() as { processed: string; metadata: Record<string,unknown>; errors: string[]; mimeType: string }
    const processedKey = d.inputMinioKey.replace(/(\.[^.]+)$/, '_processed$1')
    await uploadToMinio(processedKey, Buffer.from(result.processed, 'base64'), result.mimeType)
    // Normalize and validate metadata
    const rawMetadata = result.metadata ?? {}
    const parseNumber = (v: unknown) => {
      if (typeof v === 'number') return Math.round(v)
      if (typeof v === 'string') {
        const n = parseFloat(v)
        return Number.isNaN(n) ? undefined : Math.round(n)
      }
      return undefined
    }

    const dpi = parseNumber(rawMetadata['dpi'])
    const width = parseNumber(rawMetadata['width'])
    const height = parseNumber(rawMetadata['height'])
    const colorModeRaw = typeof rawMetadata['colorMode'] === 'string' ? String(rawMetadata['colorMode']).toUpperCase() : undefined
    const validColorModes = ['RGB','CMYK','GRAYSCALE','LAB']
    const colorMode = colorModeRaw && validColorModes.includes(colorModeRaw) ? colorModeRaw as 'RGB'|'CMYK'|'GRAYSCALE'|'LAB' : null

    // The journal's artwork rules (Publisher Setup › Artwork / Colour):
    // line art (1-bit bitmaps) and photos have separate minimum
    // resolutions; CMYK may be required for print; formats may be limited.
    const { settings } = await settingsForSubmission(d.submissionId)
    const isLineArt = rawMetadata['bitmap'] === true
    const targetDpi = isLineArt ? settings.artwork.lineArtMinDpi : settings.artwork.photoMinDpi
    const kindLabel = isLineArt ? 'line art' : 'print'
    // An explicit colour mode on the job wins; otherwise the journal's rule.
    // Greyscale is fine for a CMYK journal (printed on the black plate).
    const cmykRequired = settings.colour.printColour === 'CMYK_REQUIRED'
    const targetColorMode = d.targetColorMode ?? (cmykRequired ? 'CMYK' : undefined)

    // Validation checks — worded for the editor and author, since these are
    // shown as the reason a file "needs revision".
    const validationIssues: string[] = [...(result.errors ?? [])]
    const needsDpiFix = d.tasks.includes('VALIDATE_DPI') && (dpi === undefined || dpi < targetDpi)
    if (needsDpiFix) {
      validationIssues.push(dpi === undefined
        ? `Resolution unknown — the file has no DPI information. ${isLineArt ? 'Line art' : 'Print'} needs at least ${targetDpi} dpi.`
        : `Resolution is ${dpi} dpi — ${kindLabel} needs at least ${targetDpi} dpi.`)
    }

    const colourOk = colorMode === targetColorMode || (targetColorMode === 'CMYK' && colorMode === 'GRAYSCALE')
    const needsColorFix = d.tasks.includes('VALIDATE_COLORMODE') && !!targetColorMode && !colourOk
    if (needsColorFix) {
      validationIssues.push(targetColorMode === 'CMYK'
        ? `Colour mode is ${colorMode ?? 'unknown'} — this journal prints in CMYK, so colour figures must be CMYK (or greyscale).`
        : `Colour mode is ${colorMode ?? 'unknown'} — ${targetColorMode} is required.`)
    }

    const format = typeof rawMetadata['format'] === 'string' ? rawMetadata['format'].toUpperCase() : null
    const accepted = settings.artwork.acceptedFormats as readonly string[]
    const wrongFormat = !!format && !accepted.includes(format)
    if (wrongFormat) validationIssues.push(`${format} files aren't accepted by this journal — send ${accepted.join(', ')}.`)

    const passed = validationIssues.length === 0
    const checked = {
      ...asRecord(JSON.parse(JSON.stringify(result.metadata ?? {}))),
      validation: {
        needsDpiFix,
        needsColorFix,
        dpi,
        width,
        height,
        colorMode,
        targetDpi,
        targetColorMode: targetColorMode ?? null,
        lineArt: isLineArt,
        format,
        wrongFormat,
        issues: validationIssues,
      },
    }

    await saveResult(d.assetId, d.inputMinioKey, passed ? 'PENDING' : 'NEEDS_REVISION',
      ({ error: _error, detail: _detail, ...current }) => ({ ...current, ...checked }),
      {
        minioKeyProcessed: processedKey,
        dpi: dpi ?? null,
        width: width ?? null,
        height: height ?? null,
        colorMode,
        processedAt: new Date(),
      })

    return { processedKey, issues: validationIssues }
  } catch (err) {
    const unreadable = err instanceof UnreadableImageError
    const error = unreadable
      ? 'The image could not be read — the file may be damaged or incomplete. Upload it again.'
      : 'The image check could not run. It will be retried automatically.'
    await saveResult(d.assetId, d.inputMinioKey, unreadable ? 'REJECTED' : 'PENDING',
      current => ({ ...current, error, detail: err instanceof Error ? err.message : String(err) }))
    // An unreadable file fails the same way every time; anything else
    // (service down, network) may be transient and is worth retrying.
    throw unreadable ? new UnrecoverableError(error) : err
  }
}

interface VectorResult {
  pdf: string; preview: string; issues: string[]; colorMode: 'RGB' | 'CMYK' | 'GRAYSCALE' | null
  widthMm: number; heightMm: number; pages: number
}

// EPS, SVG and PDF drawings: no resolution of their own, but they can lack
// fonts or hold hairlines and low-resolution pictures. EPS and SVG also get
// a PDF copy, which is what typesetting can place.
async function checkVector(d: ImageJob, input: Buffer, kind: 'svg' | 'eps' | 'pdf') {
  const { settings } = await settingsForSubmission(d.submissionId)
  const res = await fetch(`${process.env.IMAGE_SERVICE_URL ?? 'http://localhost:5002'}/vector`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ file: input.toString('base64'), kind, minDpi: settings.artwork.photoMinDpi }),
  })
  if (!res.ok) {
    const { error } = await res.json().catch(() => ({})) as { error?: string }
    const message = error ?? `The image service answered ${res.status}`
    throw res.status === 400 ? new UnreadableImageError(message) : new Error(message)
  }
  const r = await res.json() as VectorResult
  const base = d.inputMinioKey.replace(/\.[^./]+$/, '')
  const previewKey = `${base}_preview.png`
  await uploadToMinio(previewKey, Buffer.from(r.preview, 'base64'), 'image/png')
  let pdfKey: string | null = null
  if (kind !== 'pdf') {
    pdfKey = `${base}_vector.pdf`
    await uploadToMinio(pdfKey, Buffer.from(r.pdf, 'base64'), 'application/pdf')
  }

  const issues = [...r.issues]
  const format = kind.toUpperCase()
  const accepted = settings.artwork.acceptedFormats as readonly string[]
  if (!accepted.includes(format)) issues.push(`${format} files aren't accepted by this journal — send ${accepted.join(', ')}.`)
  if (settings.colour.printColour === 'CMYK_REQUIRED' && r.colorMode === 'RGB')
    issues.push('Colour mode is RGB — this journal prints in CMYK, so colour figures must be CMYK (or greyscale).')

  await saveResult(d.assetId, d.inputMinioKey, issues.length ? 'NEEDS_REVISION' : 'PENDING',
    ({ error: _error, detail: _detail, qa: _qa, ...current }) => ({
      ...current, vector: { kind, pdfKey, widthMm: r.widthMm, heightMm: r.heightMm },
      validation: { format, colorMode: r.colorMode, issues },
    }),
    { minioKeyProcessed: previewKey, colorMode: r.colorMode, dpi: null, width: null, height: null, processedAt: new Date() })
  return { previewKey, pdfKey, issues }
}

class UnreadableImageError extends Error {}
