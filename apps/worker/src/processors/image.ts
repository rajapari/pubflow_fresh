import { UnrecoverableError, type Job } from 'bullmq'
import type { Prisma } from '@pubflow/db'
import { ImageJobSchema } from '@pubflow/types'
import { prisma } from '../lib/prisma.js'
import { downloadFromMinio, uploadToMinio } from '../lib/storage.js'

export async function imageProcessor(job: Job) {
  const d = ImageJobSchema.parse(job.data)
  await prisma.asset.update({ where: { id: d.assetId }, data: { status: 'PROCESSING' } })
  try {
    const input = await downloadFromMinio(d.inputMinioKey)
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

    // Validation checks — worded for the editor and author, since these are
    // shown as the reason a file "needs revision".
    const validationIssues: string[] = [...(result.errors ?? [])]
    const needsDpiFix = d.tasks.includes('VALIDATE_DPI') && (dpi === undefined || dpi < d.targetDpi)
    if (needsDpiFix) {
      validationIssues.push(dpi === undefined
        ? `Resolution unknown — the file has no DPI information. Print needs at least ${d.targetDpi} dpi.`
        : `Resolution is ${dpi} dpi — print needs at least ${d.targetDpi} dpi.`)
    }

    const needsColorFix = d.tasks.includes('VALIDATE_COLORMODE') && !!d.targetColorMode && colorMode !== d.targetColorMode
    if (needsColorFix) validationIssues.push(`Colour mode is ${colorMode ?? 'unknown'} — ${d.targetColorMode} is required.`)

    const finalStatus = validationIssues.length ? 'NEEDS_REVISION' : 'APPROVED'

    const metadata = JSON.parse(JSON.stringify(result.metadata)) as Prisma.InputJsonValue
    const augmentedMetadata = {
      ...((metadata && typeof metadata === 'object') ? metadata : {}),
      validation: {
        needsDpiFix,
        needsColorFix,
        dpi,
        width,
        height,
        colorMode,
        targetDpi: d.targetDpi,
        targetColorMode: d.targetColorMode,
        issues: validationIssues,
      },
    } as Prisma.InputJsonValue

    await prisma.asset.update({
      where: { id: d.assetId },
      data: {
        status: finalStatus,
        minioKeyProcessed: processedKey,
        dpi,
        width,
        height,
        colorMode,
        metadata: augmentedMetadata,
        processedAt: new Date(),
      },
    })

    return { processedKey, issues: validationIssues }
  } catch (err) {
    const unreadable = err instanceof UnreadableImageError
    const error = unreadable
      ? 'The image could not be read — the file may be damaged or incomplete. Upload it again.'
      : 'The image check could not run. It will be retried automatically.'
    await prisma.asset.update({
      where: { id: d.assetId },
      data: {
        status: unreadable ? 'REJECTED' : 'PENDING',
        metadata: { error, detail: err instanceof Error ? err.message : String(err) },
      },
    })
    // An unreadable file fails the same way every time; anything else
    // (service down, network) may be transient and is worth retrying.
    throw unreadable ? new UnrecoverableError(error) : err
  }
}

class UnreadableImageError extends Error {}
