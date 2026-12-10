// Regressions from the December 2026 end-to-end demo run: bot reports reaching
// authors, the image bot overriding people, vendor proof assignment,
// supplementary files on the public page, publishing an issue in rounds, and
// what error responses give away.
import { randomUUID } from 'node:crypto'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { fetchRequestHandler } from '@trpc/server/adapters/fetch'
import { prisma } from '../src/lib/prisma.js'
import { appRouter } from '../src/routers/index.js'
import { makeCaller, registerTestFileForCleanup, type TestUser } from './caller.js'

const teardownSharedConnections = registerTestFileForCleanup()
const tag = `demo-${randomUUID().slice(0, 8)}`
const SECRET = `secret-${tag}`
const report = { status: 'done', reason: SECRET }

let tenantId: string
let tenantSlug: string
let publicationId: string
const u: Record<string, TestUser> = {}
const call = (k: string) => makeCaller(u[k]!)

async function mkUser(role: string, label: string, vendorId: string | null = null) {
  const row = await prisma.user.create({
    data: { tenantId, keycloakId: `kc-${tag}-${label}`, email: `${label}-${tag}@test.local`, role: role as never, status: 'ACTIVE', vendorId },
  })
  u[label] = { id: row.id, tenantId, role: role as never, email: row.email, vendorId }
}

async function mkSub(status: string, extra: { issueId?: string; authorId?: string; doi?: string; publishedAt?: Date } = {}) {
  return prisma.submission.create({
    data: {
      tenantId, publicationId, authorId: u['author']!.id, title: `Paper ${randomUUID()}`, keywords: ['k'],
      status: status as never, submittedAt: new Date(), ...extra,
    },
  })
}

const mkAsset = (submissionId: string, data: { assetType?: string; status?: string; filename?: string; metadata?: object } = {}) =>
  prisma.asset.create({
    data: {
      submissionId, uploadedById: u['author']!.id, filename: data.filename ?? 'f.png', minioKey: `${tenantId}/${randomUUID()}`,
      mimeType: 'image/png', fileSizeBytes: 10, assetType: (data.assetType ?? 'FIGURE') as never,
      status: (data.status ?? 'PENDING') as never, metadata: (data.metadata ?? {}) as never,
    },
  })

beforeAll(async () => {
  const tenant = await prisma.tenant.create({ data: { name: `T ${tag}`, slug: `t-${tag}` } })
  tenantId = tenant.id
  tenantSlug = tenant.slug
  const vendor = await prisma.vendor.create({ data: { tenantId, name: `Vendor ${tag}` } })
  publicationId = (await prisma.publication.create({ data: { tenantId, title: `Journal ${tag}`, vendorId: vendor.id } })).id
  await mkUser('EDITOR_IN_CHIEF', 'chief')
  await mkUser('SECTION_EDITOR', 'section')
  await mkUser('AUTHOR', 'author')
  await mkUser('PEER_REVIEWER', 'reviewer')
  await mkUser('CO_AUTHOR', 'coauthor')
  await mkUser('MANAGING_EDITOR', 'managing')
  await mkUser('VENDOR_MANAGER', 'vendorPm', vendor.id)
  await mkUser('PROOF_READER', 'vendorProof', vendor.id)
  await mkUser('PROOF_READER', 'houseProof')
})

afterAll(async () => {
  await prisma.submission.deleteMany({ where: { tenantId } })
  await prisma.tenant.deleteMany({ where: { id: tenantId } })
  await teardownSharedConnections()
})

describe('bot reports', () => {
  const reports = {
    screeningReport: report, similarityReport: report, rebuttalReport: report, complianceReport: report,
    dataAvailabilityReport: report, licenseReport: report, promoKit: report, archivalReport: report,
  }

  async function paper(authorId: string) {
    const sub = await mkSub('PEER_REVIEW', { authorId })
    await prisma.submission.update({ where: { id: sub.id }, data: { ...reports, apcReport: { status: 'invoiced', amountCents: 5 } } })
    await prisma.manuscript.create({
      data: { submissionId: sub.id, format: 'DOCX', minioPath: 'm', minioKey: 'k.docx', fileSizeBytes: 1, anonymization: report },
    })
    await prisma.workflowLog.createMany({
      data: [
        { submissionId: sub.id, toStatus: 'PEER_REVIEW', performedBy: 'SYSTEM', note: SECRET, metadata: report },
        { submissionId: sub.id, fromStatus: 'SUBMITTED', toStatus: 'PEER_REVIEW', performedBy: u['chief']!.id, note: 'Sent to review' },
      ],
    })
    return sub.id
  }

  it('never reach the author, who still sees the invoice and the paper history', async () => {
    const id = await paper(u['author']!.id)
    const author = call('author')
    const sub = await author.submission.byId({ id })
    const seen = [
      sub, await author.submission.list({}), await author.submission.getWorkflowHistory({ id }),
      await author.submission.getManuscriptVersions({ submissionId: id }),
      await author.copyEdit.listForSubmission({ submissionId: id }),
    ]
    expect(JSON.stringify(seen)).not.toContain(SECRET)
    expect(sub.apcReport).toMatchObject({ status: 'invoiced' })
    expect(sub.workflowLogs.map(l => l.note)).toEqual(['Sent to review'])
    expect(sub.submittedAt).toBeInstanceOf(Date)
  })

  it('never reach a reviewer', async () => {
    const id = await paper(u['author']!.id)
    await prisma.review.create({ data: { submissionId: id, reviewerId: u['reviewer']!.id, status: 'ACCEPTED' } })
    const r = call('reviewer')
    expect(JSON.stringify([await r.submission.byId({ id }), await r.submission.getWorkflowHistory({ id })])).not.toContain(SECRET)
  })

  it("are hidden from an editor on their own paper, and shown on everyone else's", async () => {
    const own = await paper(u['section']!.id)
    const other = await paper(u['author']!.id)
    expect(JSON.stringify(await call('section').submission.byId({ id: own }))).not.toContain(SECRET)
    expect((await call('section').submission.byId({ id: other })).screeningReport).toMatchObject(report)
  })
})

describe('artwork review', () => {
  it('records who decided, which is what stops the image bot overriding it', async () => {
    const sub = await mkSub('ARTWORK_PROCESSING')
    const asset = await mkAsset(sub.id, { status: 'NEEDS_REVISION', metadata: { qa: 'Review it manually.', validation: { issues: ['72 dpi'] } } })
    const approved = await call('section').asset.approve({ id: asset.id })
    expect(approved).toMatchObject({ status: 'APPROVED', reviewedById: u['section']!.id, metadata: { validation: { issues: ['72 dpi'] } } })
    expect(approved.reviewedAt).toBeInstanceOf(Date)
    expect(approved.metadata).not.toHaveProperty('qa')

    const other = await mkAsset(sub.id)
    const sentBack = await call('section').asset.reject({ id: other.id, reason: 'Crop it' })
    expect(sentBack).toMatchObject({ status: 'NEEDS_REVISION', reviewedById: u['section']!.id })
  })
})

describe('vendor project manager', () => {
  it("assigns the vendor's own proofreaders, and nobody else's", async () => {
    const sub = await mkSub('TYPESETTING')
    await prisma.output.create({
      data: { submissionId: sub.id, format: 'PDF_PRINT', engine: 'LATEX', minioKey: 'x.pdf', status: 'COMPLETED', generatedAt: new Date(), preflightReport: { status: 'pass' } },
    })
    const pm = call('vendorPm')
    expect((await pm.user.list({ role: 'PROOF_READER' })).map(p => p.id)).toEqual([u['vendorProof']!.id])
    const review = await pm.proofReview.assign({ submissionId: sub.id, reviewerId: u['vendorProof']!.id })
    expect(review.reviewerId).toBe(u['vendorProof']!.id)
    await expect(pm.proofReview.assign({ submissionId: sub.id, reviewerId: u['houseProof']!.id })).rejects.toThrow(/own vendor/i)
  })
})

describe('the author as proof reviewer', () => {
  const ready = async (authorId?: string) => {
    const sub = await mkSub('TYPESETTING', authorId ? { authorId } : {})
    await prisma.output.create({
      data: { submissionId: sub.id, format: 'PDF_PRINT', engine: 'LATEX', minioKey: 'x.pdf', status: 'COMPLETED', generatedAt: new Date(), preflightReport: { status: 'pass' } },
    })
    return sub
  }

  it.each(['section', 'vendorPm'])('%s can pick and assign them, and they can decide', async (who) => {
    const sub = await ready()
    const [picked] = await call(who).proofReview.assignableAuthors({ submissionId: sub.id })
    expect(picked).toMatchObject({ id: u['author']!.id, role: 'AUTHOR' })
    const review = await call(who).proofReview.assign({ submissionId: sub.id, reviewerId: picked!.id })
    await call('author').proofReview.submit({ id: review.id, status: 'NEEDS_REVISION', comments: 'Fix Table 2' })
    const [mine] = await call('author').proofReview.listForSubmission({ submissionId: sub.id })
    expect(mine).toMatchObject({ status: 'NEEDS_REVISION', comments: 'Fix Table 2' })
    expect((await prisma.submission.findUniqueOrThrow({ where: { id: sub.id } })).status).toBe('TYPESETTING')
  })

  it("is only for their own paper, and authors can't use the picker", async () => {
    const sub = await ready(u['reviewer']!.id)
    await expect(call('section').proofReview.assign({ submissionId: sub.id, reviewerId: u['author']!.id })).rejects.toThrow(/paper's author/)
    await expect(call('author').proofReview.assignableAuthors({ submissionId: sub.id })).rejects.toThrow(/Only editors/)
  })
})

describe('supplementary files', () => {
  it('only approved ones are public, and only on a published article', async () => {
    const doi = `10.9999/${tag}-supp`
    const sub = await mkSub('PUBLISHED', { doi })
    const ok = await mkAsset(sub.id, { assetType: 'SUPPLEMENTARY', status: 'APPROVED', filename: "Daten 'é' (v1).csv" })
    const pending = await mkAsset(sub.id, { assetType: 'SUPPLEMENTARY' })
    const figure = await mkAsset(sub.id, { status: 'APPROVED' })
    const anyone = makeCaller(null)

    const article = await anyone.portal.article({ tenantSlug, doi })
    expect(article.supplementary.map(a => a.id)).toEqual([ok.id])
    expect(JSON.stringify(article)).not.toContain('minioKey')

    const { url } = await anyone.portal.supplementaryDownloadUrl({ tenantSlug, assetId: ok.id })
    expect(decodeURIComponent(url)).toContain("attachment; filename*=UTF-8''Daten%20%27%C3%A9%27%20%28v1%29.csv")
    for (const a of [pending, figure])
      await expect(anyone.portal.supplementaryDownloadUrl({ tenantSlug, assetId: a.id })).rejects.toThrow(/NOT_FOUND/)
    await expect(anyone.portal.supplementaryDownloadUrl({ tenantSlug: 'other', assetId: ok.id })).rejects.toThrow(/NOT_FOUND/)

    await prisma.submission.update({ where: { id: sub.id }, data: { status: 'WITHDRAWN' } })
    await expect(anyone.portal.supplementaryDownloadUrl({ tenantSlug, assetId: ok.id })).rejects.toThrow(/NOT_FOUND/)
  })
})

describe('publishing an issue in rounds', () => {
  it('later papers can be published into it without touching the earlier ones', async () => {
    const chief = call('chief')
    const issue = await prisma.issue.create({ data: { publicationId, year: 2026, isSpecial: true, acceptingSubmissions: true, title: 'SI' } })
    const first = await mkSub('APPROVED', { issueId: issue.id })
    const early = await mkSub('PROOF_REVIEW', { issueId: issue.id })

    expect(await chief.issue.publish({ id: issue.id })).toEqual({ published: 1 })
    const round1 = await prisma.issue.findUniqueOrThrow({ where: { id: issue.id } })
    const firstOut = await prisma.submission.findUniqueOrThrow({ where: { id: first.id } })
    expect(firstOut).toMatchObject({ status: 'PUBLISHED', publishedAt: round1.publishedAt })

    // Nothing new is ready.
    await expect(chief.issue.publish({ id: issue.id })).rejects.toThrow(/already published/i)
    // What's out stays; what isn't can still be taken out or added.
    await expect(chief.issue.removeSubmission({ issueId: issue.id, submissionId: first.id })).rejects.toThrow(/stays in its issue/i)
    await chief.issue.removeSubmission({ issueId: issue.id, submissionId: early.id })
    await prisma.submission.update({ where: { id: early.id }, data: { status: 'APPROVED' } })
    await chief.issue.assignSubmission({ issueId: issue.id, submissionId: early.id })

    // Two clicks at once publish it once.
    const clicks = await Promise.allSettled([chief.issue.publish({ id: issue.id }), chief.issue.publish({ id: issue.id })])
    expect(clicks.filter(c => c.status === 'fulfilled')).toHaveLength(1)
    const lateOut = await prisma.submission.findUniqueOrThrow({ where: { id: early.id }, include: { workflowLogs: true } })
    expect(lateOut.status).toBe('PUBLISHED')
    expect(lateOut.workflowLogs.filter(l => l.toStatus === 'PUBLISHED')).toHaveLength(1)
    expect(lateOut.publishedAt!.getTime()).toBeGreaterThan(round1.publishedAt!.getTime())
    expect((await prisma.issue.findUniqueOrThrow({ where: { id: issue.id } })).publishedAt).toEqual(round1.publishedAt)
    expect((await prisma.submission.findUniqueOrThrow({ where: { id: first.id } })).publishedAt).toEqual(firstOut.publishedAt)
  })

  it('keeps the call of a published special issue open until it is closed', async () => {
    const issue = await prisma.issue.create({
      data: { publicationId, year: 2026, isSpecial: true, acceptingSubmissions: true, title: 'Open', publishedAt: new Date() },
    })
    const openIds = async () => (await call('author').issue.openSpecialIssues({ publicationId })).map(i => i.id)
    expect(await openIds()).toContain(issue.id)
    await expect(call('chief').issue.update({ id: issue.id, title: 'Renamed' })).rejects.toThrow(/published issue/i)
    await call('chief').issue.update({ id: issue.id, acceptingSubmissions: false })
    expect(await openIds()).not.toContain(issue.id)
  })

  it("the public page shows the article's own date", async () => {
    const doi = `10.9999/${tag}-date`
    const issue = await prisma.issue.create({ data: { publicationId, year: 2025, publishedAt: new Date('2025-01-15') } })
    await mkSub('PUBLISHED', { issueId: issue.id, doi, publishedAt: new Date('2026-06-01') })
    const article = await makeCaller(null).portal.article({ tenantSlug, doi })
    expect(article.publishedAt).toEqual(new Date('2026-06-01'))
    expect(article.copyright).toContain('2026')
  })
})

describe('lists and queues', () => {
  it("a co-author's submissions list holds only papers they can open", async () => {
    const own = await mkSub('SUBMITTED', { authorId: u['coauthor']!.id })
    const listed = await mkSub('SUBMITTED')
    await prisma.submission.update({ where: { id: listed.id }, data: { coAuthors: [{ name: 'C', email: u['coauthor']!.email! }] } })
    const c = call('coauthor')
    expect((await c.submission.list({})).submissions.map(x => x.id)).toEqual([own.id])
    expect((await c.coauthor.mine()).map(x => x.id)).toEqual([listed.id])
  })

  it('artwork waiting on finished papers is out of the way, but still listed under All', async () => {
    const live = await mkAsset((await mkSub('ARTWORK_PROCESSING')).id)
    const done = await mkAsset((await mkSub('PUBLISHED')).id)
    const find = async (inProgressOnly: boolean) =>
      (await call('section').asset.listAll({ statuses: ['PENDING'], inProgressOnly, limit: 100 })).assets.map(a => a.id)
    expect(await find(true)).toContain(live.id)
    expect(await find(true)).not.toContain(done.id)
    expect(await find(false)).toContain(done.id)
  })

  it("a published article's files can't be regenerated", async () => {
    const sub = await mkSub('PUBLISHED')
    await expect(call('section').typesetting.triggerJob({ submissionId: sub.id, engine: 'LATEX', outputFormat: 'PDF_PRINT' }))
      .rejects.toThrow(/published/i)
  })

  it('the managing editor is refused the typesetting queue (the page says "No access")', async () => {
    await expect(call('managing').typesetting.listSubmissions({})).rejects.toMatchObject({ code: 'FORBIDDEN' })
  })
})

describe('error responses', () => {
  const ask = async (path: string, ctx: object, input?: object) => {
    const res = await fetchRequestHandler({
      endpoint: '/trpc', router: appRouter, createContext: () => ctx as never,
      req: new Request(`http://x/trpc/${path}${input ? `?input=${encodeURIComponent(JSON.stringify(input))}` : ''}`),
    })
    return res.text()
  }

  it('never carry a stack trace, whatever NODE_ENV is', async () => {
    expect(process.env.NODE_ENV).not.toBe('production')
    const body = await ask('user.me', { user: null })
    expect(body).toContain('UNAUTHORIZED')
    expect(body).not.toMatch(/stack|\.ts:\d/)
  })

  it('hide what went wrong internally', async () => {
    const broken = new Proxy({}, { get: () => { throw new Error('Invalid prisma invocation in D:\\\\app\\\\x.ts:12') } })
    const body = await ask('portal.journal', { user: null, prisma: broken }, { tenantSlug: 'x' })
    expect(body).toContain('Something went wrong')
    expect(body).not.toMatch(/prisma|\.ts:\d/)
  })
})
