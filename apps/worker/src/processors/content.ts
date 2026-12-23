// ── Content masters (X1) ─────────────────────────────────
// Every article is kept as JATS 1.3 and every book as BITS 2.1 (a chapter
// or entry of an edited book as a BITS fragment, assembled into its book).
// The master is built from the latest manuscript, or from a Word or XML
// file sent back as an edit; PDF, EPUB and HTML are generated from it.
// The front matter always comes from PubFlow's record.
import type { Job } from 'bullmq'
import { Queue, UnrecoverableError } from 'bullmq'
import type { Prisma } from '@pubflow/db'
import {
  ContentJobSchema, QUEUES, LICENSE_INFO, copyrightStatement, masterKindFor, masterFormat, partTypeFor,
  normalizeTemplateClassName, workflowFor, type ContentJob, type MasterKind, type MasterOutputFormat,
} from '@pubflow/types'
import { prisma } from '../lib/prisma.js'
import { downloadFromMinio, uploadToMinio } from '../lib/storage.js'
import { getConnection } from '../lib/redis-connection.js'
import { settingsForSubmission } from '../lib/production-settings.js'

const pandocQueue = new Queue(QUEUES.PANDOC, { connection: getConnection() })
const latexQueue = new Queue(QUEUES.LATEX, { connection: getConnection() })

const PANDOC_URL = () => process.env.PANDOC_SERVICE_URL ?? 'http://localhost:4000'
const XMLVALIDATE_URL = () => process.env.XMLVALIDATE_SERVICE_URL ?? 'http://localhost:4300'

/** Hooks for tests: the services and queues, swapped without module mocking. */
export const contentServices = {
  async enqueue(engine: 'PANDOC' | 'LATEX', data: Record<string, unknown>): Promise<void> {
    await (engine === 'PANDOC' ? pandocQueue : latexQueue).add('typeset', data)
  },
  async call<T>(path: string, body: unknown): Promise<T> {
    const res = await fetch(`${PANDOC_URL()}${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    })
    const text = await res.text()
    let parsed: Record<string, unknown> = {}
    try { parsed = JSON.parse(text) } catch { /* not JSON */ }
    if (!res.ok) {
      const message = typeof parsed.error === 'string' ? parsed.error : text
      // 4xx: the file or the record is the problem; retrying won't help.
      throw res.status < 500 ? new UnrecoverableError(message) : new Error(message)
    }
    return parsed as T
  },
  async validate(kind: 'jats' | 'bits', xml: string): Promise<{ status: string; checks: unknown[] } | { status: 'error'; error: string }> {
    try {
      const res = await fetch(`${XMLVALIDATE_URL()}/validate`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind, content: Buffer.from(xml).toString('base64') }),
      })
      const body = await res.json() as { status?: string; checks?: unknown[]; error?: string }
      return res.ok && body.status ? { status: body.status, checks: body.checks ?? [] } : { status: 'error', error: body.error ?? `HTTP ${res.status}` }
    } catch (err) {
      return { status: 'error', error: err instanceof Error ? err.message : String(err) }
    }
  },
}

type Person = { given?: string; surname: string; role: string; orcid?: string; email?: string; affiliation?: string; corresponding?: boolean }
type Meta = Record<string, unknown>
type MasterReply = { xml: string; root: string; media: Record<string, string>; notes: string[]; warnings: string[] }

const splitName = (name: string): { given?: string; surname: string } => {
  const parts = name.trim().split(/\s+/)
  return parts.length > 1 ? { given: parts.slice(0, -1).join(' '), surname: parts[parts.length - 1] } : { surname: parts[0] || 'Unknown' }
}

/** The licence and copyright the record gives the work (also used for the
 *  JATS written straight from a manuscript). */
async function rights(submissionId: string, publisherName: string | null, licence: Parameters<typeof copyrightStatement>[0]): Promise<Meta> {
  const sub = await prisma.submission.findUniqueOrThrow({
    where: { id: submissionId },
    select: { licenseType: true, publishedAt: true, issue: { select: { year: true, publishedAt: true } } },
  })
  const thisYear = new Date().getFullYear()
  const year = sub.publishedAt?.getFullYear() ?? (sub.issue?.publishedAt ? thisYear : sub.issue?.year ?? thisYear)
  const { holder, statement } = copyrightStatement(licence, year, publisherName)
  const meta: Meta = { copyright: { statement, year: String(year), holder } }
  if (sub.licenseType) {
    const info = LICENSE_INFO[sub.licenseType]
    meta.license = { type: sub.licenseType === 'ALL_RIGHTS_RESERVED' ? 'restricted' : 'open-access', ...(info.url ? { link: info.url } : {}), text: info.label }
  }
  return meta
}

/** The front matter, from the record: never from the file. */
export async function recordMeta(submissionId: string): Promise<{ meta: Meta; flavour: string }> {
  const sub = await prisma.submission.findUniqueOrThrow({
    where: { id: submissionId },
    include: {
      author: { select: { firstName: true, lastName: true, email: true, orcid: true, affiliation: true } },
      publication: { select: { title: true, issn: true, isbn: true, type: true } },
      issue: { select: { volume: true, number: true, year: true } },
      parent: { select: { id: true, title: true, workflowKey: true } },
    },
  })
  const prod = await settingsForSubmission(submissionId)
  const kind = masterKindFor(sub.workflowKey)
  const imported = (sub.importedMetadata ?? {}) as Record<string, unknown>
  const editsTheBook = kind === 'assembled'
  const lead: Person = {
    given: sub.author.firstName ?? undefined,
    surname: sub.author.lastName || sub.author.firstName || sub.author.email,
    role: editsTheBook ? 'editor' : 'author',
    orcid: sub.author.orcid ?? undefined, email: sub.author.email,
    affiliation: sub.author.affiliation ?? undefined, corresponding: true,
  }
  const co = (Array.isArray(sub.coAuthors) ? sub.coAuthors : []) as Array<{ name?: string; email?: string; affiliation?: string; orcid?: string; role?: string }>
  const people: Person[] = [lead, ...co.filter(c => c.name).map(c => ({
    ...splitName(c.name!), role: c.role || (editsTheBook ? 'editor' : 'author'),
    orcid: c.orcid || undefined, email: c.email || undefined, affiliation: c.affiliation || undefined,
  }))]
  const isbn = [imported.isbn, sub.publication.type !== 'JOURNAL' && !sub.parentId ? sub.publication.isbn : null]
    .filter((x): x is string => typeof x === 'string' && !!x)
  const meta: Meta = {
    title: sub.title,
    ...(typeof imported.subtitle === 'string' ? { subtitle: imported.subtitle } : {}),
    abstract: sub.abstract ?? undefined,
    keywords: sub.keywords,
    doi: sub.doi ?? undefined,
    contributors: people,
    publisherName: prod.publisherName ?? undefined,
    pubDate: sub.publishedAt?.toISOString().slice(0, 10),
    ...(await rights(submissionId, prod.publisherName, prod.settings.licence)),
  }
  if (kind === 'jats') {
    meta.journal = { title: sub.publication.title, issn: sub.publication.issn ?? undefined }
    if (sub.issue) meta.issue = { volume: sub.issue.volume, number: sub.issue.number }
  } else {
    meta.isbn = [...new Set(isbn)]
    meta.bookType = sub.workflowKey === 'edited-volume' ? 'edited-volume' : sub.workflowKey === 'reference-work' ? 'reference' : sub.workflowKey === 'textbook' ? 'textbook' : 'monograph'
    if (typeof imported.edition === 'string') meta.edition = imported.edition
  }
  if (kind === 'part') {
    meta.partType = partTypeFor(sub.workflowKey)
    meta.book = sub.parent ? (await recordMeta(sub.parent.id)).meta : { title: sub.publication.title }
  }
  // A volume of a multi-volume set names its set.
  if (sub.parent && sub.parent.workflowKey === 'multi-volume-set') {
    meta.collection = { title: sub.parent.title, ...(sub.issueOrder != null ? { volume: sub.issueOrder } : {}) }
  }
  return { meta, flavour: prod.settings.validation.jatsFlavour }
}

const INPUT_FORMAT: Record<string, string> = { DOCX: 'docx', ODT: 'odt', LATEX: 'latex', MARKDOWN: 'markdown' }

async function latestManuscript(submissionId: string) {
  const ms = await prisma.manuscript.findFirst({ where: { submissionId, isLatest: true }, orderBy: { uploadedAt: 'desc' } })
  if (!ms) return null
  const ext = ms.minioKey.split('.').pop()?.toLowerCase()
  const format = INPUT_FORMAT[ms.format]
  if (!format || (ms.format === 'DOCX' && ext === 'doc'))
    throw new UnrecoverableError(`A ${ms.format === 'DOCX' ? '.doc' : ms.format} manuscript cannot become a master: send it as Word (.docx), ODT, LaTeX or Markdown.`)
  return { id: ms.id, format, content: await downloadFromMinio(ms.minioKey) }
}

const safeRel = (rel: string) => !!rel && !rel.startsWith('/') && !rel.split('/').includes('..') && !/^[A-Za-z]:/.test(rel)

async function mediaPayload(media: Record<string, string>): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  for (const [rel, key] of Object.entries(media)) out[rel] = (await downloadFromMinio(key)).toString('base64')
  return out
}

// ── Approved artwork (F0) ────────────────────────────────
// The master's figures take the artwork approved in PubFlow, with the
// caption and alt text kept there, matched by figure number. Until F0 the
// typeset files only ever had the manuscript's own images.

type FigureSpec = { number: number; label: string; href: string; caption?: string; altText?: string; filename: string }

/** "Figure 3", "Fig. 3", or failing a label "fig03.png": the number. */
export function figureNumberOf(label: string | null, filename: string): number | null {
  const m = (label ?? '').match(/fig(?:ure)?\.?\s*(\d{1,3})\b/i) ?? filename.match(/fig(?:ure)?[\s_.-]*0*(\d{1,3})(?!\d)/i)
  return m ? Number(m[1]) : null
}

const IMAGE_URL = () => process.env.IMAGE_SERVICE_URL ?? 'http://localhost:5002'

/** A file LaTeX, EPUB and HTML can all use: PNG or JPEG as uploaded,
 *  other raster formats converted to a full-size PNG. */
async function typesettable(data: Buffer): Promise<{ data: Buffer; ext: '.png' | '.jpg' } | null> {
  if (data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { data, ext: '.png' }
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return { data, ext: '.jpg' }
  try {
    const res = await fetch(`${IMAGE_URL()}/process`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ image: data.toString('base64'), tasks: ['CONVERT_FORMAT'] }),
    })
    if (!res.ok) return null
    const body = await res.json() as { processed?: string; mimeType?: string }
    if (!body.processed || body.mimeType !== 'image/png') return null
    return { data: Buffer.from(body.processed, 'base64'), ext: '.png' }
  } catch {
    return null
  }
}

/** The approved figures to put in the master, their files (base64, under
 *  artwork/) and notes on any that can't be used. */
export async function approvedArtwork(submissionId: string): Promise<{ figures: FigureSpec[]; media: Record<string, string>; notes: string[] }> {
  const assets = await prisma.asset.findMany({
    where: { submissionId, assetType: 'FIGURE' },
    orderBy: { uploadedAt: 'desc' },
    select: { filename: true, figureLabel: true, caption: true, altText: true, status: true, minioKey: true, metadata: true },
  })
  const figures: FigureSpec[] = [], media: Record<string, string> = {}, notes: string[] = []
  const taken = new Set<number>()
  for (const a of assets) {
    const n = figureNumberOf(a.figureLabel, a.filename)
    if (n === null) { notes.push(`${a.filename} has no figure number (label), so it can't be placed.`); continue }
    const label = `Figure ${n}`
    if (a.status !== 'APPROVED') {
      if (!taken.has(n)) notes.push(`${label} (${a.filename}) is not approved yet: the last approved file, or the manuscript's image, is used.`)
      continue
    }
    if (taken.has(n)) { notes.push(`${a.filename} is an older approved file for ${label}; the newest is used.`); continue }
    taken.add(n)
    if ((a.metadata as { vector?: unknown } | null)?.vector) {
      notes.push(`${label} (${a.filename}) is a vector figure: it is placed once its print and web versions are made (F1). The manuscript's image is used.`)
      continue
    }
    const file = await typesettable(await downloadFromMinio(a.minioKey))
    if (!file) { notes.push(`${label} (${a.filename}) couldn't be converted for typesetting: the manuscript's image is used.`); continue }
    const href = `artwork/figure-${n}${file.ext}`
    media[href] = file.data.toString('base64')
    figures.push({ number: n, label, href, filename: a.filename, ...(a.caption ? { caption: a.caption } : {}), ...(a.altText ? { altText: a.altText } : {}) })
  }
  return { figures, media, notes }
}

/** Store a finished build as the next version and make it the latest. */
async function store(
  masterId: string, submissionId: string, kind: MasterKind, reply: MasterReply,
  extraMedia: Record<string, string> = {}, extraNotes: string[] = [],
) {
  const last = await prisma.contentMaster.aggregate({ where: { submissionId }, _max: { version: true } })
  const version = (last._max.version ?? 0) + 1
  const base = `masters/${submissionId}/v${version}`
  const media: Record<string, string> = { ...extraMedia }
  for (const [rel, b64] of Object.entries(reply.media)) {
    if (!safeRel(rel)) continue
    const key = `${base}/${rel}`
    await uploadToMinio(key, Buffer.from(b64, 'base64'), 'application/octet-stream')
    media[rel] = key
  }
  const minioKey = `${base}/master.xml`
  await uploadToMinio(minioKey, Buffer.from(reply.xml), 'application/xml')
  // An editing copy, except for a book of parts: its parts are edited.
  let editKey: string | null = null
  if (kind !== 'assembled') {
    const copy = await contentServices.call<{ content: string }>('/editing-copy', { xml: reply.xml, resources: await mediaPayload(media) })
    editKey = `${base}/edit.docx`
    await uploadToMinio(editKey, Buffer.from(copy.content, 'base64'), 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')
  }
  const validation = await contentServices.validate(kind === 'jats' ? 'jats' : 'bits', reply.xml)
  const sub = await prisma.submission.findUniqueOrThrow({ where: { id: submissionId }, select: { status: true } })
  return prisma.$transaction(async tx => {
    await tx.contentMaster.updateMany({ where: { submissionId, isLatest: true }, data: { isLatest: false } })
    const row = await tx.contentMaster.update({
      where: { id: masterId },
      data: {
        version, status: 'COMPLETED', minioKey, editKey, media: media as Prisma.InputJsonValue,
        notes: [...extraNotes, ...reply.notes] as Prisma.InputJsonValue,
        validation: { ...validation, ranAt: new Date().toISOString() } as Prisma.InputJsonValue,
        isLatest: true, completedAt: new Date(), errorMessage: null,
      },
    })
    await tx.workflowLog.create({
      data: {
        submissionId, toStatus: sub.status, performedBy: row.createdById ?? 'SYSTEM',
        note: `Content master v${version} (${masterFormat(kind)}) ${row.source === 'edit' ? 'from an edited file' : row.source === 'assembled' ? 'assembled from its parts' : row.source === 'artwork' ? 'with the approved artwork put in again' : 'built from the manuscript'}`,
        metadata: { masterId, version, validation: validation.status } as Prisma.InputJsonValue,
      },
    })
    return row
  })
}

/** A part's latest master, built from its manuscript first if it has none. */
async function partMaster(partId: string, title: string) {
  const ready = await prisma.contentMaster.findFirst({ where: { submissionId: partId, isLatest: true, status: 'COMPLETED' } })
  if (ready) return ready
  const ms = await latestManuscript(partId)
  if (!ms) throw new UnrecoverableError(`"${title}" has no manuscript yet, so the book cannot be assembled.`)
  const row = await prisma.contentMaster.create({ data: { submissionId: partId, kind: 'BITS', source: 'manuscript', sourceManuscriptId: ms.id, status: 'PROCESSING' } })
  const { meta, flavour } = await recordMeta(partId)
  const art = await approvedArtwork(partId)
  const reply = await contentServices.call<MasterReply>('/master', { kind: 'part', inputFormat: ms.format, content: ms.content.toString('base64'), meta, jatsFlavour: flavour, figures: art.figures })
  return store(row.id, partId, 'part', { ...reply, media: { ...reply.media, ...art.media } }, {}, art.notes)
}

async function assembleBook(d: ContentJob) {
  const parts = await prisma.submission.findMany({
    where: { parentId: d.submissionId, status: { notIn: ['REJECTED', 'WITHDRAWN'] } },
    orderBy: [{ issueOrder: { sort: 'asc', nulls: 'last' } }, { createdAt: 'asc' }],
    select: { id: true, title: true },
  })
  if (parts.length === 0) throw new UnrecoverableError('The book has no chapters or entries to assemble yet.')
  const masters = []
  for (const p of parts) masters.push(await partMaster(p.id, p.title))
  const xmls = await Promise.all(masters.map(async m => (await downloadFromMinio(m.minioKey!)).toString('utf-8')))
  const { meta, flavour } = await recordMeta(d.submissionId)
  // The book's own document (introduction, front matter), if written.
  const own = await latestManuscript(d.submissionId)
  let intro: MasterReply | null = null
  if (own) intro = await contentServices.call<MasterReply>('/master', { kind: 'book', inputFormat: own.format, content: own.content.toString('base64'), meta, jatsFlavour: flavour })
  const reply = await contentServices.call<MasterReply>('/assemble', { meta, parts: xmls, intro: intro?.xml })
  // Images: the book's own under i/, part n's under pn/ (as /assemble moved them).
  const media: Record<string, string> = {}
  masters.forEach((m, i) => {
    for (const [rel, key] of Object.entries((m.media ?? {}) as Record<string, string>)) media[`p${i + 1}/${rel}`] = key
  })
  const introMedia = Object.fromEntries(Object.entries(intro?.media ?? {}).map(([rel, b64]) => [`i/${rel}`, b64]))
  const notes = masters.map((m, i) => `Part ${i + 1}: "${parts[i].title}" (master v${m.version}).`)
  return store(d.masterId, d.submissionId, 'assembled', { ...reply, media: introMedia }, media, notes)
}

async function buildFromFile(d: ContentJob, kind: Exclude<MasterKind, 'assembled'>, input: { format: string; content: Buffer }) {
  const { meta, flavour } = await recordMeta(d.submissionId)
  const art = await approvedArtwork(d.submissionId)
  const built = await contentServices.call<MasterReply>('/master', { kind, inputFormat: input.format, content: input.content.toString('base64'), meta, jatsFlavour: flavour, figures: art.figures })
  const reply = { ...built, media: { ...built.media, ...art.media } }
  // An XML edit keeps the images of the version it was made from: a
  // restored master (W2) its own, an edit those of the master in use.
  let media: Record<string, string> = {}
  if (input.format === 'xml') {
    const restored = d.editMinioKey
      ? await prisma.contentMaster.findFirst({ where: { submissionId: d.submissionId, minioKey: d.editMinioKey, status: 'COMPLETED' } })
      : null
    const prev = restored ?? await prisma.contentMaster.findFirst({ where: { submissionId: d.submissionId, isLatest: true, status: 'COMPLETED' } })
    media = (prev?.media ?? {}) as Record<string, string>
  }
  return store(d.masterId, d.submissionId, kind, reply, media, art.notes)
}

// ── Outputs ──────────────────────────────────────────────

const PANDOC_OUT: Partial<Record<MasterOutputFormat, string>> = { EPUB: 'epub', HTML: 'html', JATS_XML: 'jats' }

async function defaultLatexTemplate(tenantId: string, publicationId: string) {
  const pub = await prisma.publication.findUniqueOrThrow({ where: { id: publicationId }, select: { publisherId: true } })
  const rows = await prisma.layoutTemplate.findMany({
    where: {
      tenantId, isDefault: true, status: 'READY', targetEngine: 'LATEX',
      OR: [{ publicationId }, ...(pub.publisherId ? [{ publisherId: pub.publisherId, publicationId: null }] : []), { publisherId: null, publicationId: null }],
    },
  })
  const rank = (r: { publicationId: string | null; publisherId: string | null }) => r.publicationId ? 0 : r.publisherId ? 1 : 2
  return rows.sort((a, b) => rank(a) - rank(b))[0] ?? null
}

/** Queue each file from the master: the same jobs typesetting runs. */
export async function generateOutputs(master: { id: string; submissionId: string; kind: 'JATS' | 'BITS'; minioKey: string | null; media: unknown }, formats: readonly MasterOutputFormat[], requestedById?: string) {
  if (!master.minioKey || formats.length === 0) return []
  const sub = await prisma.submission.findUniqueOrThrow({ where: { id: master.submissionId }, select: { tenantId: true, publicationId: true } })
  const inputFormat = master.kind === 'JATS' ? 'jats' : 'bits'
  const resourceKeys = (master.media ?? {}) as Record<string, string>
  const template = formats.some(f => f.startsWith('PDF')) ? await defaultLatexTemplate(sub.tenantId, sub.publicationId) : null
  const ids: string[] = []
  for (const format of [...new Set(formats)]) {
    const engine = format.startsWith('PDF') ? 'LATEX' : 'PANDOC'
    const output = await prisma.output.create({
      data: { submissionId: master.submissionId, format, engine, minioKey: '', status: 'QUEUED', masterId: master.id, requestedById: requestedById ?? null },
    })
    ids.push(output.id)
    const common = { submissionId: master.submissionId, outputId: output.id, inputMinioKey: master.minioKey, inputFormat, resourceKeys }
    if (engine === 'PANDOC') {
      await contentServices.enqueue('PANDOC', { type: 'PANDOC', ...common, outputFormat: PANDOC_OUT[format], options: { citationStyle: 'apa' } })
    } else {
      const className = template ? normalizeTemplateClassName(template.name) : (master.kind === 'BITS' ? 'book' : 'article')
      await contentServices.enqueue('LATEX', {
        type: 'LATEX', ...common, documentClass: className, engine: 'xelatex', passes: 2,
        ...(template?.generatedMinioKey ? { templateMinioKey: template.generatedMinioKey, templateClassName: className } : {}),
      })
    }
  }
  return ids
}

export async function contentProcessor(job: Job) {
  const d = ContentJobSchema.parse(job.data)
  if (d.action === 'outputs') {
    const master = await prisma.contentMaster.findFirst({ where: { id: d.masterId, submissionId: d.submissionId, status: 'COMPLETED' } })
    if (!master) return { skipped: 'The master is gone' }
    return { outputs: await generateOutputs(master, d.generate, d.requestedById) }
  }
  // Deleted with its submission while waiting: nothing to build.
  const pending = await prisma.contentMaster.findUnique({ where: { id: d.masterId }, select: { id: true } })
  if (!pending) return { skipped: 'The master was deleted before it could be built' }
  await prisma.contentMaster.update({ where: { id: d.masterId }, data: { status: 'PROCESSING' } })
  try {
    const sub = await prisma.submission.findUniqueOrThrow({ where: { id: d.submissionId }, select: { workflowKey: true } })
    const kind = masterKindFor(sub.workflowKey)
    if (!kind) throw new UnrecoverableError(`A ${workflowFor(sub.workflowKey).name.toLowerCase()} has no text of its own: each of its volumes has a master.`)
    let master
    if (d.action === 'artwork') {
      // F0: the approved artwork put into the master in use, keeping its
      // text: corrections and edits made to it are not lost.
      if (kind === 'assembled') throw new UnrecoverableError('Artwork goes into each chapter or entry; assemble the book again after.')
      const current = await prisma.contentMaster.findFirst({ where: { submissionId: d.submissionId, isLatest: true, status: 'COMPLETED' } })
      if (!current?.minioKey) throw new UnrecoverableError('There is no master yet to put the artwork into.')
      master = await buildFromFile({ ...d, editMinioKey: current.minioKey }, kind, { format: 'xml', content: await downloadFromMinio(current.minioKey) })
    } else if (d.action === 'edit') {
      if (kind === 'assembled') throw new UnrecoverableError('Edit the chapter or entry itself, then assemble the book again.')
      if (!d.editMinioKey || !d.editFormat) throw new UnrecoverableError('No edited file was sent.')
      master = await buildFromFile(d, kind, { format: d.editFormat, content: await downloadFromMinio(d.editMinioKey) })
    } else if (kind === 'assembled') {
      master = await assembleBook(d)
    } else {
      const ms = await latestManuscript(d.submissionId)
      if (!ms) throw new UnrecoverableError('There is no manuscript to build the master from.')
      await prisma.contentMaster.update({ where: { id: d.masterId }, data: { sourceManuscriptId: ms.id } })
      master = await buildFromFile(d, kind, ms)
    }
    const outputs = await generateOutputs(master, d.generate, d.requestedById)
    return { masterId: master.id, version: master.version, outputs }
  } catch (err) {
    const final = err instanceof UnrecoverableError || job.attemptsMade + 1 >= (job.opts.attempts ?? 1)
    if (final) await prisma.contentMaster.update({ where: { id: d.masterId }, data: { status: 'FAILED', errorMessage: err instanceof Error ? err.message : String(err), completedAt: new Date() } })
    throw err
  }
}
