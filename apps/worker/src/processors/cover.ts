// ── Print cover bot ──────────────────────────────────────
// Back, spine and front of an issue on one sheet (services/preflight /cover).
// The spine is worked out from the page count and the paper. Result and its
// details land on Issue.coverReport.
import type { Job } from 'bullmq'
import type { Prisma } from '@pubflow/db'
import { IssueCoverJobSchema } from '@pubflow/types'
import { prisma } from '../lib/prisma.js'
import { downloadFromMinio, uploadToMinio } from '../lib/storage.js'
import { settingsForPublication } from '../lib/production-settings.js'

const SERVICE = process.env.PREFLIGHT_SERVICE_URL ?? 'http://localhost:4200'

async function post<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(`${SERVICE}${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })
  if (!res.ok) throw new Error(`The cover could not be made: ${(await res.text()).slice(0, 300)}`)
  return res.json() as Promise<T>
}

export async function coverProcessor(job: Job) {
  const d = IssueCoverJobSchema.parse(job.data)
  const save = (report: object) => prisma.issue.updateMany({
    where: { id: d.issueId },
    data: { coverReport: { ...report, ranAt: new Date().toISOString() } as Prisma.InputJsonValue },
  })
  try {
    const issue = await prisma.issue.findUniqueOrThrow({
      where: { id: d.issueId },
      include: {
        publication: { select: { title: true, issn: true } },
        setupFiles: { where: { kind: 'COVER' }, orderBy: { createdAt: 'desc' }, take: 1, select: { minioKey: true } },
      },
    })
    const { settings: { page } } = await settingsForPublication(issue.publicationId)

    let pages = d.pages
    if (!pages) {
      if (!issue.compiledPdfKey) throw new Error('Put the issue together first, or enter the number of pages')
      const pdf = await downloadFromMinio(issue.compiledPdfKey)
      pages = (await post<{ pageCount: number }>('/merge', { pdfs: [pdf.toString('base64')] })).pageCount
    }

    // The journal's own cover is a fair front for an issue without one.
    const art = issue.setupFiles[0] ?? await prisma.setupFile.findFirst({
      where: { kind: 'COVER', publicationId: issue.publicationId }, orderBy: { createdAt: 'desc' }, select: { minioKey: true },
    })
    const year = issue.isSpecial && issue.publishedAt ? issue.publishedAt.getFullYear() : issue.year
    const { pdf, report } = await post<{ pdf: string; report: object }>('/cover', {
      pages, caliperUm: d.caliperUm, ...page,
      journal: issue.publication.title,
      issueLine: [issue.volume && `Volume ${issue.volume}`, issue.number && `Issue ${issue.number}`, year].filter(Boolean).join(', '),
      issueTitle: issue.title,
      issn: issue.publication.issn,
      ...(art ? { image: (await downloadFromMinio(art.minioKey)).toString('base64') } : {}),
    })
    const key = `issues/${d.issueId}/cover.pdf`
    await uploadToMinio(key, Buffer.from(pdf, 'base64'), 'application/pdf')
    const full = { status: 'done', key, pages, caliperUm: d.caliperUm, ...report }
    await save(full)
    return full
  } catch (err) {
    await save({ status: 'error', error: err instanceof Error ? err.message : String(err) })
    throw err
  }
}
