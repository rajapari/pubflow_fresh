// X9: the full journal flow, end to end, on every push and pull request
// (CI's Test Suites job runs every API test). One article goes from a draft
// to a published issue through the same procedures the pages call, as the
// people who do each step: the author, the editor-in-chief, a section
// editor, a peer reviewer, the in-house production editor, and a vendor's
// copy editor, artwork editor, typesetter and proofreader. At each stage
// the scoped-access rules are checked: who sees the paper, who has it on
// their workspace task list (W1), and who is refused.
//
// On mocks: nothing outside PubFlow is called. The worker is not running,
// so its jobs stay queued; where a later step needs what a job makes (the
// typeset PDF), the test does the worker's part by writing the output the
// worker would. The worker's own processors are tested in apps/worker.
import { randomUUID } from 'node:crypto'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { QUEUES, type UserRole } from '@pubflow/types'
import { prisma } from '../src/lib/prisma.js'
import { getMinio, getQueues, makeCaller, registerTestFileForCleanup, type TestUser } from './caller.js'
import { docxOf } from './fixtures.js'

const teardownSharedConnections = registerTestFileForCleanup()
const tag = `flow-${randomUUID().slice(0, 8)}`
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
// A 1×1 PNG.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')

let tenantId: string, otherTenantId: string, journal: string, otherJournal: string, vendorId: string
let paperId: string, otherVendorPaper: string
const u: Record<string, TestUser> = {}
const as = (who: string) => makeCaller(u[who]!)

async function mkUser(label: string, role: UserRole, extra: { tenantId?: string; vendorId?: string } = {}) {
  const t = extra.tenantId ?? tenantId
  const row = await prisma.user.create({
    data: { tenantId: t, keycloakId: `kc-${tag}-${label}`, email: `${label}-${tag}@test.local`, role, status: 'ACTIVE', firstName: label, vendorId: extra.vendorId ?? null },
  })
  u[label] = { id: row.id, tenantId: t, role, email: row.email, vendorId: extra.vendorId ?? null }
}

const status = async () => (await prisma.submission.findUniqueOrThrow({ where: { id: paperId } })).status
const sees = async (who: string, id = paperId) => {
  try { await as(who).submission.byId({ id }); return true } catch { return false }
}
const hasTask = async (who: string) => (await as(who).workspace.tasks({})).some(t => t.submissionId === paperId)

async function uploadManuscript(who: string, paras: string[]) {
  const body = docxOf(paras)
  const { uploadId, key } = await as(who).submission.getUploadUrl({ submissionId: paperId, filename: 'paper.docx', mimeType: DOCX, size: body.length })
  await getMinio().putObject(key, body, DOCX)
  return as(who).submission.confirmUpload({ submissionId: paperId, uploadId })
}

/** Who may see the paper now, and who has it as a task. */
async function expectAccess(expected: { sees: string[]; hidden: string[]; tasks?: string[]; noTasks?: string[] }) {
  for (const who of expected.sees) expect(await sees(who), `${who} sees the paper`).toBe(true)
  for (const who of expected.hidden) expect(await sees(who), `${who} does not see the paper`).toBe(false)
  for (const who of expected.tasks ?? []) expect(await hasTask(who), `${who} has it as a task`).toBe(true)
  for (const who of expected.noTasks ?? []) expect(await hasTask(who), `${who} has no task on it`).toBe(false)
}

beforeAll(async () => {
  tenantId = (await prisma.tenant.create({ data: { name: `T ${tag}`, slug: `t-${tag}` } })).id
  otherTenantId = (await prisma.tenant.create({ data: { name: `O ${tag}`, slug: `o-${tag}` } })).id
  vendorId = (await prisma.vendor.create({ data: { tenantId, name: `Vendor ${tag}` } })).id
  // The vendor runs production for this journal, not the other one.
  journal = (await prisma.publication.create({ data: { tenantId, title: `Journal ${tag}`, vendorId } })).id
  otherJournal = (await prisma.publication.create({ data: { tenantId, title: `Other ${tag}` } })).id

  await mkUser('author', 'AUTHOR')
  await mkUser('otherAuthor', 'AUTHOR')
  await mkUser('chief', 'EDITOR_IN_CHIEF')
  await mkUser('section', 'SECTION_EDITOR')
  await mkUser('reviewer', 'PEER_REVIEWER')
  await mkUser('otherReviewer', 'PEER_REVIEWER')
  await mkUser('production', 'PRODUCTION_EDITOR')
  await mkUser('vendorPm', 'VENDOR_MANAGER', { vendorId })
  await mkUser('copy', 'COPY_EDITOR', { vendorId })
  await mkUser('artwork', 'ARTWORK_EDITOR', { vendorId })
  await mkUser('typesetter', 'TYPESETTER', { vendorId })
  await mkUser('proofreader', 'PROOF_READER', { vendorId })
  await mkUser('outsider', 'EDITOR_IN_CHIEF', { tenantId: otherTenantId })

  // A paper of the other journal, in production: never the vendor's.
  otherVendorPaper = (await prisma.submission.create({
    data: { tenantId, publicationId: otherJournal, authorId: u.otherAuthor!.id, status: 'COPY_EDITING', title: `Other journal paper ${tag}`, keywords: ['k'] },
  })).id
})

afterAll(async () => {
  await prisma.submission.deleteMany({ where: { tenantId: { in: [tenantId, otherTenantId] } } })
  await prisma.tenant.deleteMany({ where: { id: { in: [tenantId, otherTenantId] } } })
  await teardownSharedConnections()
})

const VENDOR = ['vendorPm', 'copy', 'artwork', 'typesetter', 'proofreader']

/** The emails queued about this paper so far, by template. Every state,
 *  since a dev worker may already have sent them. */
async function emails(): Promise<string[]> {
  const jobs = await getQueues()[QUEUES.NOTIFICATION].getJobs(['waiting', 'delayed', 'prioritized', 'active', 'completed', 'failed'], 0, 5000)
  return jobs.filter(j => (j.data as { data?: { submissionId?: string } }).data?.submissionId === paperId)
    .map(j => (j.data as { template: string }).template)
}

describe('a journal article, from draft to published issue', () => {
  it('1 · the author starts a draft, uploads the manuscript and submits it', async () => {
    const sub = await as('author').submission.create({
      publicationId: journal, title: `An end-to-end article ${tag}`, keywords: ['flows', 'testing'],
      abstract: 'This article exists to walk the whole journal flow from a draft to a published issue, as each role.',
    })
    paperId = sub.id
    expect(await status()).toBe('DRAFT')
    await uploadManuscript('author', ['Introduction.', 'Methods.', 'Results.'])

    await expectAccess({ sees: ['author'], hidden: ['otherAuthor', 'reviewer', 'outsider', ...VENDOR], tasks: ['author'], noTasks: ['copy'] })
    expect((await as('author').workspace.open({ submissionId: paperId, file: 'manuscript' })).access).toBe('edit')

    await as('author').submission.updateCompliance({ id: paperId, licenseType: 'CC_BY', agreeToCopyright: true })
    await as('author').submission.submit({ id: paperId })
    expect(await status()).toBe('SUBMITTED')
    // The editors hear of it, and the author gets a receipt.
    expect(await emails()).toEqual(expect.arrayContaining(['SUBMISSION_RECEIVED', 'SUBMISSION_ACKNOWLEDGED']))
    // Once submitted, the author only reads it.
    expect((await as('author').workspace.open({ submissionId: paperId, file: 'manuscript' })).access).toBe('read')
  })

  it('2 · the section editor screens it and sends it to peer review', async () => {
    await expectAccess({ sees: ['section', 'chief'], hidden: ['reviewer', 'outsider', ...VENDOR], tasks: ['section'] })
    await as('section').submission.advanceStatus({ submissionId: paperId, toStatus: 'DESK_REVIEW' })
    await as('section').submission.advanceStatus({ submissionId: paperId, toStatus: 'PEER_REVIEW' })
    expect(await status()).toBe('PEER_REVIEW')
  })

  it('3 · a reviewer is invited, accepts and reports; only they see it among reviewers', async () => {
    await as('section').review.assignReviewer({ submissionId: paperId, reviewerId: u.reviewer!.id })
    const review = await prisma.review.findFirstOrThrow({ where: { submissionId: paperId, reviewerId: u.reviewer!.id } })
    await expectAccess({ sees: ['reviewer'], hidden: ['otherReviewer', 'outsider', ...VENDOR], tasks: ['reviewer'], noTasks: ['otherReviewer'] })
    // Reviewers read the file; their comments go in the review.
    expect((await as('reviewer').workspace.open({ submissionId: paperId, file: 'manuscript' })).access).toBe('read')

    await as('reviewer').review.acceptInvitation({ reviewId: review.id })
    await as('reviewer').review.startReview({ reviewId: review.id })
    await as('reviewer').review.submit({ reviewId: review.id, recommendation: 'MAJOR_REVISION', comments: 'The methods need more detail before this can go further.' })
    expect((await prisma.review.findUniqueOrThrow({ where: { id: review.id } })).status).toBe('SUBMITTED')
  })

  it('4 · the editor-in-chief asks for revisions; the author revises and resubmits', async () => {
    // Decisions stay with the editor-in-chief.
    await expect(as('section').submission.makeDecision({ submissionId: paperId, decision: 'MAJOR_REVISION' })).rejects.toThrow()
    await as('chief').submission.makeDecision({ submissionId: paperId, decision: 'MAJOR_REVISION', notes: 'Please expand the methods.' })
    expect(await status()).toBe('REVISION_REQUIRED')
    expect((await as('author').workspace.open({ submissionId: paperId, file: 'manuscript' })).access).toBe('edit')

    // The decision kept a snapshot of the reviewed version; the revision comes after it.
    const before = await prisma.manuscript.findFirstOrThrow({ where: { submissionId: paperId, isLatest: true } })
    expect(before.source).toBe('snapshot')
    const v = await uploadManuscript('author', ['Introduction.', 'Methods, in more detail.', 'Results.'])
    expect(v).toMatchObject({ version: before.version + 1, pendingApproval: false, conflict: false })
    await as('author').submission.submit({ id: paperId })
    expect(await status()).toBe('REVISED')
    expect(await emails()).toEqual(expect.arrayContaining(['REVISION_RECEIVED', 'REVISION_ACKNOWLEDGED']))
  })

  it('5 · the editor-in-chief accepts it; the vendor sees it only now', async () => {
    // DEF-23: the vendor's copy editor sees it only once it is given to them, in step 6.
    await expectAccess({ sees: ['chief'], hidden: VENDOR })
    await as('chief').submission.makeDecision({ submissionId: paperId, decision: 'ACCEPT' })
    expect(await status()).toBe('ACCEPTED')
    await expectAccess({ sees: ['vendorPm', 'production'], hidden: ['copy', 'otherReviewer', 'outsider'] })
    // Vendor staff never get the reviews.
    const asVendor = await as('vendorPm').submission.byId({ id: paperId }) as { reviews?: unknown[] }
    expect(asVendor.reviews ?? []).toEqual([])
    // …nor another journal's papers.
    expect(await sees('vendorPm', otherVendorPaper)).toBe(false)
  })

  it("6 · the vendor's copy editor copyedits with tracked changes; production approves", async () => {
    await as('production').copyEdit.assign({ submissionId: paperId, editorId: u.copy!.id })
    expect(await status()).toBe('COPY_EDITING')
    await expectAccess({ sees: ['copy'], hidden: ['outsider'], tasks: ['copy'] })
    const task = (await as('copy').workspace.tasks({})).find(t => t.submissionId === paperId)!
    expect(task.assignments.map(a => a.type)).toContain('copyedit')
    expect(task.files.find(f => f.file === 'manuscript')).toMatchObject({ access: 'suggest', editor: 'onlyoffice' })
    // An author's new file now waits for approval instead of replacing the manuscript.
    expect(await uploadManuscript('author', ['A late change.'])).toMatchObject({ pendingApproval: true })

    const ce = await prisma.copyEdit.findFirstOrThrow({ where: { submissionId: paperId } })
    await as('copy').copyEdit.start({ id: ce.id })
    const body = docxOf(['Introduction.', 'Methods, in more detail (copyedited).', 'Results.'])
    const { minioKey } = await as('copy').copyEdit.getUploadUrl({ id: ce.id, filename: 'edited.docx', mimeType: DOCX, size: body.length })
    await getMinio().putObject(minioKey, body, DOCX)
    await as('copy').copyEdit.submitEdited({ id: ce.id, minioKey, filename: 'edited.docx', comments: 'House style applied.' })
    await as('production').copyEdit.approve({ id: ce.id })
    expect(await status()).toBe('ARTWORK_PROCESSING')
  })

  it("7 · the vendor's artwork editor approves the figure; production moves it to typesetting", async () => {
    // The page names the new figure itself, as here.
    const { minioKey } = await as('author').asset.getUploadUrl({ submissionId: paperId, filename: 'figure1.png', mimeType: 'image/png', assetType: 'FIGURE' })
    const assetId = randomUUID()
    await getMinio().putObject(minioKey, PNG, 'image/png')
    await as('author').asset.confirmUpload({ submissionId: paperId, assetId, minioKey, filename: 'figure1.png', mimeType: 'image/png', fileSizeBytes: PNG.length, assetType: 'FIGURE', figureLabel: 'Figure 1', altText: 'A single pixel.' })
    await expectAccess({ sees: ['artwork'], hidden: ['outsider'], tasks: ['artwork'] })
    expect((await as('artwork').workspace.open({ submissionId: paperId, file: 'artwork' })).access).toBe('edit')
    await as('artwork').asset.approve({ id: assetId })

    await as('production').submission.advanceStatus({ submissionId: paperId, toStatus: 'TYPESETTING' })
    expect(await status()).toBe('TYPESETTING')
  })

  it("8 · the vendor's typesetter typesets it (the worker's part done here)", async () => {
    await expectAccess({ sees: ['typesetter'], hidden: ['outsider'], tasks: ['typesetter'] })
    // No worker runs here: the master build queued on arrival at
    // typesetting never finishes. Typesetting waits for a build under way
    // (OBS-40), so mark it failed; the file is then made from the manuscript.
    await prisma.contentMaster.updateMany({ where: { submissionId: paperId, status: 'QUEUED' }, data: { status: 'FAILED' } })
    const job = await as('typesetter').typesetting.triggerJob({ submissionId: paperId, engine: 'LATEX', outputFormat: 'PDF_PRINT' }) as { outputId?: string; id?: string }
    const output = await prisma.output.findFirstOrThrow({ where: { submissionId: paperId, format: 'PDF_PRINT' }, orderBy: { createdAt: 'desc' } })
    expect(job).toBeTruthy()
    expect(output.status).toBe('QUEUED')
    // The worker's part: the PDF it would have written.
    const key = `${tenantId}/${paperId}/proof-${tag}.pdf`
    await getMinio().putObject(key, Buffer.from('%PDF-1.4\n%%EOF\n'), 'application/pdf')
    // …and the preflight bot's report on it, which proofing waits for.
    await prisma.output.update({
      where: { id: output.id },
      data: { status: 'COMPLETED', minioKey: key, generatedAt: new Date(), fileSizeBytes: 16, preflightReport: { status: 'pass', checks: [], ranAt: new Date().toISOString() } },
    })
  })

  it("9 · production sends the proof to the vendor's proofreader, who approves it", async () => {
    await as('production').proofReview.assign({ submissionId: paperId, reviewerId: u.proofreader!.id })
    // Sending the proof moves the paper to proof review.
    expect(await status()).toBe('PROOF_REVIEW')
    await expectAccess({ sees: ['proofreader'], hidden: ['outsider'], tasks: ['proofreader'] })
    const proof = await as('proofreader').workspace.open({ submissionId: paperId, file: 'proof' })
    expect(proof).toMatchObject({ access: 'comment', editor: 'proof' })

    const round = await prisma.proofReview.findFirstOrThrow({ where: { submissionId: paperId, reviewerId: u.proofreader!.id } })
    await as('proofreader').proofReview.submit({ id: round.id, status: 'APPROVED', comments: 'Clean.' })
    expect(await status()).toBe('APPROVED')
  })

  it('10 · the editor-in-chief publishes the issue; production staff of the vendor no longer see it', async () => {
    const issue = await as('production').issue.create({ publicationId: journal, volume: 1, number: 1, year: 2026, title: `Issue ${tag}` }) as { id: string }
    await as('production').issue.assignSubmission({ issueId: issue.id, submissionId: paperId })
    // Only the editor-in-chief publishes.
    await expect(as('production').issue.publish({ id: issue.id })).rejects.toThrow()
    await as('chief').issue.publish({ id: issue.id })
    expect(await status()).toBe('PUBLISHED')
    await expectAccess({ sees: ['author', 'chief'], hidden: [...VENDOR, 'outsider', 'otherReviewer'] })
  })

  it('every step is in the paper history, in order', async () => {
    const steps = await prisma.workflowLog.findMany({ where: { submissionId: paperId }, orderBy: { createdAt: 'asc' }, select: { toStatus: true } })
    const path = steps.map(s => s.toStatus).filter((s, i, a) => s !== a[i - 1])
    expect(path).toEqual([
      'DRAFT', 'SUBMITTED', 'DESK_REVIEW', 'PEER_REVIEW', 'REVISION_REQUIRED', 'REVISED', 'ACCEPTED', 'COPY_EDITING',
      'ARTWORK_PROCESSING', 'TYPESETTING', 'PROOF_REVIEW', 'APPROVED', 'PUBLISHED',
    ])
  })
})
