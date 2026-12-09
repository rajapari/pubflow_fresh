// ── Anonymizer (double-blind peer review) ────────────────
// Makes the copy of one manuscript version that reviewers get when the
// publication runs double-blind review: services/preflight /anonymize
// removes author names (citation forms), emails, ORCIDs, affiliations and
// file metadata. The result is stored next to the original and recorded on
// Manuscript.anonymizedKey / .anonymization. Reviewers are never given the
// original instead — if this fails, they wait for an editor (API side).
import type { Prisma } from '@pubflow/db'
import { prisma } from '../lib/prisma.js'
import { downloadFromMinio, uploadToMinio } from '../lib/storage.js'

const KIND: Record<string, string> = {
  DOCX: 'docx', ODT: 'odt', PDF: 'pdf', LATEX: 'latex', MARKDOWN: 'markdown', RTF: 'rtf', ZIP: 'zip',
}
const MIME: Record<string, string> = {
  DOCX: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  ODT: 'application/vnd.oasis.opendocument.text', PDF: 'application/pdf',
  LATEX: 'application/x-tex', MARKDOWN: 'text/markdown', RTF: 'application/rtf', ZIP: 'application/zip',
}

/** Storage key for a version's blind copy: same folder, ".blind" before the extension. */
export function blindKeyFor(minioKey: string): string {
  const m = minioKey.match(/^(.*?)(\.[^./]+)?$/)!
  return `${m[1]}.blind${m[2] ?? ''}`
}

type Person = { given?: string; family?: string; name?: string; email?: string; orcid?: string; affiliation?: string }

export async function runAnonymize(submissionId: string, manuscriptId: string, force = false) {
  const ms = await prisma.manuscript.findFirst({
    where: { id: manuscriptId, submissionId },
    include: {
      submission: {
        include: {
          author: { select: { firstName: true, lastName: true, email: true, orcid: true, affiliation: true } },
          publication: { select: { doubleBlindReview: true } },
        },
      },
    },
  })
  if (!ms) return { skipped: true, reason: 'manuscript not found' }
  if (!ms.submission.publication.doubleBlindReview) return { skipped: true, reason: 'not a double-blind publication' }
  // An editor's own replacement copy is never overwritten by the bot
  // unless they asked for a re-run.
  const current = ms.anonymization as { source?: string } | null
  if (current?.source === 'editor' && !force) return { skipped: true, reason: 'editor-provided copy' }

  const a = ms.submission.author
  const people: Person[] = [
    { given: a.firstName ?? '', family: a.lastName ?? '', email: a.email, orcid: a.orcid ?? '', affiliation: a.affiliation ?? '' },
    ...((Array.isArray(ms.submission.coAuthors) ? ms.submission.coAuthors : []) as Person[])
      .map(c => ({ name: c.name, email: c.email, orcid: c.orcid, affiliation: c.affiliation })),
  ]

  const record = (anonymization: Record<string, unknown>, anonymizedKey: string | null) =>
    prisma.manuscript.update({
      where: { id: ms.id },
      data: {
        anonymizedKey,
        anonymization: { ...anonymization, source: 'bot', ranAt: new Date().toISOString() } as Prisma.InputJsonValue,
      },
    })

  let body: { status: string; file?: string; report?: Record<string, unknown> }
  try {
    const original = await downloadFromMinio(ms.minioKey)
    const res = await fetch(`${process.env.PREFLIGHT_SERVICE_URL ?? 'http://localhost:4200'}/anonymize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ file: original.toString('base64'), kind: KIND[ms.format] ?? 'unknown', people }),
      signal: AbortSignal.timeout(120_000),
    })
    if (!res.ok) throw new Error(`anonymize service returned ${res.status}`)
    body = await res.json() as typeof body
  } catch (err) {
    // Service down or timed out: retryable — the API re-queues it the next
    // time a reviewer asks for the file.
    await record({ status: 'error', retryable: true, reason: `The anonymizer could not be reached (${String(err)}).` }, null)
    return { status: 'error' }
  }

  if (body.status !== 'done' || !body.file) {
    await record({ status: body.status === 'unsupported' ? 'unsupported' : 'error', ...(body.report ?? {}) }, null)
  } else {
    const key = blindKeyFor(ms.minioKey)
    await uploadToMinio(key, Buffer.from(body.file, 'base64'), MIME[ms.format] ?? 'application/octet-stream')
    await record({ status: 'done', ...(body.report ?? {}) }, key)
  }

  const residual = (body.report?.['residual'] as unknown[] | undefined)?.length ?? 0
  await prisma.workflowLog.create({
    data: {
      submissionId, toStatus: ms.submission.status, performedBy: 'SYSTEM',
      note: body.status === 'done'
        ? `Blind-review copy of v${ms.version} prepared${residual ? ` — ${residual} name${residual === 1 ? '' : 's'} for an editor to check` : ''}`
        : `Blind-review copy of v${ms.version} could not be made automatically — an editor needs to upload one`,
    },
  })
  return { status: body.status }
}
