// Publishing roles added 2026-12-09: managing editor, guest editor, vendor
// staff, research integrity officer, co-author, finance, marketing and board
// member. Each test drives the real routers through the scoped context
// (lib/access-scope.ts) to check what each role can and cannot reach.
// Also covers the holes closed in the same round: section editors jumping
// to ACCEPTED via advanceStatus, any AUTHOR reaching any manuscript, and
// user.list exposing every tenant user to everyone.
import { randomUUID } from 'node:crypto'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { prisma } from '../src/lib/prisma.js'
import { makeCaller, registerTestFileForCleanup, type TestUser } from './caller.js'
import { canAccessManuscript } from '../src/lib/submission-access.js'

const teardownSharedConnections = registerTestFileForCleanup()
const tag = `roles-${randomUUID().slice(0, 8)}`

let tenantId: string
let tenantSlug: string
let pubA: string        // outsourced to the vendor
let pubB: string        // in-house
let vendorId: string
let specialIssueId: string
const u: Record<string, TestUser> = {}
const s: Record<string, string> = {}  // submissions by label

const call = (k: string) => makeCaller(u[k]!)

async function mkUser(role: string, label: string, extra: { vendorId?: string } = {}) {
  const row = await prisma.user.create({
    data: {
      tenantId, keycloakId: `kc-${tag}-${label}`, email: `${label}-${tag}@test.local`,
      role: role as never, status: 'ACTIVE', vendorId: extra.vendorId ?? null,
    },
  })
  u[label] = { id: row.id, tenantId, role: role as never, email: row.email, vendorId: row.vendorId }
  return row
}

async function mkSub(label: string, data: {
  publicationId: string; authorId: string; status: string; targetIssueId?: string; coAuthors?: unknown[]; doi?: string
}) {
  const row = await prisma.submission.create({
    data: {
      tenantId, publicationId: data.publicationId, authorId: data.authorId,
      title: `${label} submission ${tag} long title`, keywords: ['k'], status: data.status as never,
      targetIssueId: data.targetIssueId ?? null, coAuthors: (data.coAuthors ?? []) as never,
      doi: data.doi ?? null, submittedAt: new Date(),
    },
  })
  s[label] = row.id
  return row
}

beforeAll(async () => {
  const tenant = await prisma.tenant.create({ data: { name: `T ${tag}`, slug: `t-${tag}` } })
  tenantId = tenant.id
  tenantSlug = tenant.slug
  const vendor = await prisma.vendor.create({ data: { tenantId, name: `Vendor ${tag}` } })
  vendorId = vendor.id
  pubA = (await prisma.publication.create({ data: { tenantId, title: `Journal A ${tag}`, vendorId } })).id
  pubB = (await prisma.publication.create({ data: { tenantId, title: `Journal B ${tag}` } })).id

  await mkUser('EDITOR_IN_CHIEF', 'chief')
  await mkUser('SECTION_EDITOR', 'section')
  await mkUser('MANAGING_EDITOR', 'managing')
  const guest = await mkUser('GUEST_EDITOR', 'guest')
  await mkUser('PRODUCTION_EDITOR', 'production')
  await mkUser('VENDOR_MANAGER', 'vendorPm', { vendorId })
  await mkUser('COPY_EDITOR', 'vendorCopy', { vendorId })
  await mkUser('COPY_EDITOR', 'houseCopy')
  await mkUser('RESEARCH_INTEGRITY_OFFICER', 'integrity')
  await mkUser('FINANCE_MANAGER', 'finance')
  await mkUser('MARKETING_MANAGER', 'marketing')
  await mkUser('BOARD_MEMBER', 'board')
  await mkUser('PEER_REVIEWER', 'reviewer')
  const author = await mkUser('AUTHOR', 'author')
  await mkUser('AUTHOR', 'otherAuthor')
  await mkUser('CO_AUTHOR', 'coauthor')

  const issue = await prisma.issue.create({
    data: { publicationId: pubA, year: 2027, title: 'SI', isSpecial: true, acceptingSubmissions: true },
  })
  specialIssueId = issue.id
  await prisma.issueGuestEditor.create({ data: { issueId: issue.id, userId: guest.id } })

  const coAuthors = [{ name: 'Co Author', email: u['coauthor']!.email!.toUpperCase() }]
  await mkSub('special', { publicationId: pubA, authorId: author.id, status: 'SUBMITTED', targetIssueId: issue.id, coAuthors })
  // The guest editor's own paper in their special issue: they must not see it.
  await mkSub('guestOwn', { publicationId: pubA, authorId: guest.id, status: 'SUBMITTED', targetIssueId: issue.id })
  await mkSub('regularA', { publicationId: pubA, authorId: author.id, status: 'PEER_REVIEW' })
  await mkSub('acceptedA', { publicationId: pubA, authorId: author.id, status: 'ACCEPTED' })
  await mkSub('acceptedB', { publicationId: pubB, authorId: author.id, status: 'ACCEPTED' })
  await mkSub('published', { publicationId: pubB, authorId: author.id, status: 'PUBLISHED', doi: `10.9999/${tag}` })

  const review = await prisma.review.create({
    data: { submissionId: s['regularA']!, reviewerId: u['reviewer']!.id, status: 'ACCEPTED' },
  })
  s['review'] = review.id
})

afterAll(async () => {
  await prisma.submission.deleteMany({ where: { tenantId } })
  await prisma.tenant.deleteMany({ where: { id: tenantId } })
  await teardownSharedConnections()
})

const ids = (rows: { id: string }[]) => rows.map(r => r.id)

describe('decisions stay with the editor-in-chief', () => {
  it('section and managing editors cannot jump to a decision status via advanceStatus', async () => {
    for (const who of ['section', 'managing']) {
      await expect(call(who).submission.advanceStatus({ submissionId: s['regularA']!, toStatus: 'ACCEPTED' }))
        .rejects.toThrow(/editorial decision/i)
    }
    await expect(call('managing').submission.makeDecision({ submissionId: s['regularA']!, decision: 'ACCEPT' }))
      .rejects.toThrow(/FORBIDDEN|role/i)
  })

  it('managing editor runs screening but not production', async () => {
    await call('managing').submission.advanceStatus({ submissionId: s['special']!, toStatus: 'DESK_REVIEW' })
    await prisma.submission.update({ where: { id: s['special']! }, data: { status: 'SUBMITTED' } })
    await expect(call('managing').submission.advanceStatus({ submissionId: s['acceptedA']!, toStatus: 'COPY_EDITING' }))
      .rejects.toThrow()
  })

  it('managing editor can chase a reviewer, at most once a day', async () => {
    await call('managing').review.remind({ reviewId: s['review']! })
    await expect(call('managing').review.remind({ reviewId: s['review']! })).rejects.toThrow(/24|day|recent/i)
    await expect(call('author').review.remind({ reviewId: s['review']! })).rejects.toThrow(/FORBIDDEN|role/i)
  })
})

describe('guest editor', () => {
  it('sees only their special issue, never their own paper', async () => {
    const { submissions } = await call('guest').submission.list({})
    expect(ids(submissions)).toEqual([s['special']])
    await expect(call('guest').submission.byId({ id: s['regularA']! })).rejects.toThrow(/NOT_FOUND|not found/i)
    await expect(call('guest').submission.byId({ id: s['guestOwn']! })).rejects.toThrow(/NOT_FOUND|not found/i)
  })

  it('cannot read issue contents or record decisions', async () => {
    await expect(call('guest').issue.list({ publicationId: pubA })).rejects.toThrow(/FORBIDDEN/i)
    await expect(call('guest').submission.makeDecision({ submissionId: s['special']!, decision: 'ACCEPT' }))
      .rejects.toThrow(/FORBIDDEN|role/i)
    const mine = await call('guest').issue.myGuestIssues()
    expect(ids(mine)).toEqual([specialIssueId])
  })

  it('only GUEST_EDITOR users can be named, by the chief', async () => {
    await expect(call('chief').issue.setGuestEditors({ issueId: specialIssueId, userIds: [u['section']!.id] }))
      .rejects.toThrow(/Guest Editor role/i)
    await expect(call('managing').issue.setGuestEditors({ issueId: specialIssueId, userIds: [u['guest']!.id] }))
      .rejects.toThrow(/FORBIDDEN|role/i)
  })
})

describe('vendor staff', () => {
  it('see only the journals assigned to their vendor', async () => {
    const { submissions } = await call('vendorPm').submission.list({ limit: 100 })
    expect(ids(submissions)).not.toContain(s['acceptedB'])
    expect(ids(submissions)).toContain(s['acceptedA'])
    await expect(call('vendorPm').submission.byId({ id: s['acceptedB']! })).rejects.toThrow(/NOT_FOUND|not found/i)
    const pubs = await call('vendorPm').publication.list()
    expect(ids(pubs as { id: string }[])).toEqual([pubA])
  })

  it('see only papers in production', async () => {
    // DEF-23: a copy editor, the vendor's included, sees a paper only once it is given to them.
    expect(ids((await call('vendorCopy').submission.list({ limit: 100 })).submissions)).toEqual([])
    await prisma.copyEdit.create({ data: { submissionId: s['acceptedA']!, editorId: u['vendorCopy']!.id } })
    for (const who of ['vendorPm', 'vendorCopy']) {
      const { submissions, total } = await call(who).submission.list({ limit: 100 })
      expect(ids(submissions)).toEqual([s['acceptedA']])
      expect(total).toBe(1)
      expect((await call(who).submission.stats()).total).toBe(1)
      for (const label of ['special', 'regularA']) {
        await expect(call(who).submission.byId({ id: s[label]! })).rejects.toThrow(/NOT_FOUND|not found/i)
        await expect(call(who).submission.getManuscriptVersions({ submissionId: s[label]! })).rejects.toThrow(/NOT_FOUND|not found/i)
        await expect(call(who).submission.getWorkflowHistory({ id: s[label]! })).rejects.toThrow(/NOT_FOUND|not found/i)
      }
    }
    await prisma.submission.update({ where: { id: s['acceptedA']! }, data: { status: 'PUBLISHED' } })
    await expect(call('vendorPm').submission.byId({ id: s['acceptedA']! })).rejects.toThrow(/NOT_FOUND|not found/i)
    await prisma.submission.update({ where: { id: s['acceptedA']! }, data: { status: 'ACCEPTED' } })
  })

  it('never get reviews, decisions, reports or editorial history', async () => {
    const id = s['acceptedA']!
    const SECRET = `secret-${tag}`
    const report = { status: 'done', reason: SECRET }
    await prisma.submission.update({
      where: { id },
      data: {
        screeningReport: report, similarityReport: report, rebuttalReport: report, complianceReport: report,
        dataAvailabilityReport: report, licenseReport: report, apcReport: report, apcWaiverReason: SECRET,
        promoKit: report, archivalReport: report,
      },
    })
    const review = await prisma.review.create({
      data: { submissionId: id, reviewerId: u['reviewer']!.id, status: 'SUBMITTED', comments: SECRET, confidentialNotes: SECRET },
    })
    await prisma.editorialDecision.create({ data: { submissionId: id, editorId: u['chief']!.id, decision: 'ACCEPT', notes: SECRET } })
    const ms = await prisma.manuscript.create({
      data: { submissionId: id, format: 'DOCX', minioPath: 'm', minioKey: 'k.docx', fileSizeBytes: 1, anonymizedKey: SECRET, anonymization: report },
    })
    const ce = await prisma.copyEdit.create({ data: { submissionId: id, editorId: u['vendorCopy']!.id } })
    const proof = await prisma.proofReview.create({ data: { submissionId: id, reviewerId: u['section']!.id } })
    const log = (fromStatus: string | null, toStatus: string, performedBy: string, note: string, metadata: object = {}) =>
      prisma.workflowLog.create({ data: { submissionId: id, fromStatus: fromStatus as never, toStatus: toStatus as never, performedBy, note, metadata } })
    await log('PEER_REVIEW', 'ACCEPTED', u['chief']!.id, SECRET)
    await log(null, 'COPY_EDITING', 'SYSTEM', `Similarity ${SECRET}`, report)
    await log(null, 'COPY_EDITING', 'SYSTEM', `APC invoice sent ${SECRET}`)
    await log(null, 'TYPESETTING', 'SYSTEM', 'LaTeX xelatex compilation', report)

    for (const who of ['vendorPm', 'vendorCopy']) {
      const v = call(who)
      const sub = await v.submission.byId({ id })
      expect(sub.reviews).toEqual([])
      expect(sub.decisions).toEqual([])
      expect(sub.workflowLogs.map(l => l.note)).toEqual(['LaTeX xelatex compilation'])
      expect(await v.review.listForSubmission({ submissionId: id })).toEqual([])
      await expect(v.review.byId({ id: review.id })).rejects.toThrow(/NOT_FOUND|FORBIDDEN/i)
      const history = await v.submission.getWorkflowHistory({ id })
      expect(history.map(l => l.note)).toEqual(['LaTeX xelatex compilation'])
      const everything = [
        sub, history,
        await v.submission.list({}),
        await v.submission.getManuscriptVersions({ submissionId: id }),
        await v.copyEdit.list({}), await v.copyEdit.listForSubmission({ submissionId: id }), await v.copyEdit.byId({ id: ce.id }),
      ]
      expect(JSON.stringify(everything)).not.toContain(SECRET)
      await expect(v.issue.list({ publicationId: pubA })).rejects.toThrow(/FORBIDDEN/i)
      await expect(v.issue.byId({ id: specialIssueId })).rejects.toThrow(/FORBIDDEN/i)
    }
    const pm = call('vendorPm')
    expect(JSON.stringify([await pm.proofReview.byId({ id: proof.id }), await pm.typesetting.listSubmissions({})])).not.toContain(SECRET)

    // The publisher still sees it all; the author and in-house production
    // staff don't get the confidential notes (they used to, via byId).
    const chief = await call('chief').submission.byId({ id })
    expect(chief.reviews[0]?.confidentialNotes).toBe(SECRET)
    expect(chief.decisions).toHaveLength(1)
    const own = await call('author').submission.byId({ id })
    expect(own.reviews[0]).toMatchObject({ reviewer: null, reviewerId: null, confidentialNotes: null, comments: SECRET })
    expect((await call('production').submission.byId({ id })).reviews).toEqual([])

    await prisma.review.delete({ where: { id: review.id } })
    await prisma.copyEdit.delete({ where: { id: ce.id } })
    await prisma.manuscript.delete({ where: { id: ms.id } })
  })

  it('user.list shows a vendor only its own people', async () => {
    const people = await call('vendorPm').user.list({ role: 'COPY_EDITOR' })
    expect(ids(people)).toEqual([u['vendorCopy']!.id])
  })

  it('assignments respect the vendor boundary', async () => {
    await expect(call('production').copyEdit.assign({ submissionId: s['acceptedB']!, editorId: u['vendorCopy']!.id }))
      .rejects.toThrow(/vendor/i)
    await expect(call('vendorPm').copyEdit.assign({ submissionId: s['acceptedA']!, editorId: u['houseCopy']!.id }))
      .rejects.toThrow(/own vendor/i)
    await call('vendorPm').copyEdit.assign({ submissionId: s['acceptedA']!, editorId: u['vendorCopy']!.id })
  })

  it('cannot run issues (in-house only)', async () => {
    await expect(call('vendorPm').issue.create({ publicationId: pubA, year: 2027 })).rejects.toThrow(/managed by the publisher/i)
  })

  it('a vendor manager must belong to a vendor', async () => {
    await expect(call('chief').tenant.inviteUser({ email: `vm-${tag}@test.local`, role: 'VENDOR_MANAGER' }))
      .rejects.toThrow(/must belong to a vendor/i)
    await expect(call('chief').tenant.inviteUser({ email: `se-${tag}@test.local`, role: 'SECTION_EDITOR', vendorId }))
      .rejects.toThrow(/Only production roles/i)
  })
})

describe('co-author', () => {
  it('sees and confirms the paper that lists their email (case-insensitive)', async () => {
    const mine = await call('coauthor').coauthor.mine()
    expect(ids(mine)).toEqual([s['special']])
    await expect(call('coauthor').coauthor.respond({ submissionId: s['special']!, decision: 'DECLINED' }))
      .rejects.toThrow(/why/i)
    await call('coauthor').coauthor.respond({ submissionId: s['special']!, decision: 'CONFIRMED' })
    const status = await call('author').coauthor.statusFor({ submissionId: s['special']! })
    expect(status[0]?.response).toBe('CONFIRMED')
  })

  it('reaches only listed papers', async () => {
    await expect(call('coauthor').coauthor.byId({ submissionId: s['regularA']! })).rejects.toThrow(/co-author/i)
    await expect(call('otherAuthor').coauthor.statusFor({ submissionId: s['special']! })).rejects.toThrow(/FORBIDDEN/i)
    const sub = await prisma.submission.findUniqueOrThrow({ where: { id: s['special']! } })
    const authUser = (k: string) => ({ ...u[k]!, email: u[k]!.email! }) as never
    expect(await canAccessManuscript(prisma, authUser('coauthor'), sub)).toBe(true)
    // An AUTHOR who is neither the author nor listed used to pass.
    expect(await canAccessManuscript(prisma, authUser('otherAuthor'), sub)).toBe(false)
  })
})

describe('co-author access given by the corresponding author', () => {
  const draftAbstract = 'An abstract that is comfortably long enough to pass the fifty-character minimum.'
  const paper = async (status: string) => {
    const label = `shared-${randomUUID()}`
    await mkSub(label, { publicationId: pubA, authorId: u['author']!.id, status, coAuthors: [{ name: 'Co', email: u['coauthor']!.email! }] })
    const id = s[label]!
    const give = (level: 'NONE' | 'VIEW' | 'EDIT', by = 'author', email = u['coauthor']!.email!) =>
      call(by).coauthor.setAccess({ submissionId: id, email, level })
    return { id, give, co: call('coauthor') }
  }
  const file = { filename: 'm.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', size: 10 }

  it('only the corresponding author gives it, and only to listed co-authors', async () => {
    const { id, give } = await paper('DRAFT')
    for (const who of ['chief', 'coauthor', 'otherAuthor'])
      await expect(give('EDIT', who)).rejects.toThrow(/corresponding author/)
    await expect(give('EDIT', 'author', u['otherAuthor']!.email!)).rejects.toThrow(/not listed/)
    // A grant row alone isn't enough: the paper must still list them.
    await prisma.coAuthorAccess.create({ data: { submissionId: id, email: u['otherAuthor']!.email!, level: 'EDIT' } })
    await expect(call('otherAuthor').submission.byId({ id })).rejects.toThrow(/FORBIDDEN/)
  })

  it('without it they cannot open the submission; view opens it but changes nothing', async () => {
    const { id, give, co } = await paper('DRAFT')
    await expect(co.submission.byId({ id })).rejects.toThrow(/FORBIDDEN/)
    expect(ids(await co.coauthor.mine())).not.toContain(id)
    await give('VIEW')
    expect(await co.submission.byId({ id })).toMatchObject({ id, myAccess: 'VIEW' })
    expect((await co.coauthor.mine()).find(p => p.id === id)?.myAccess).toBe('VIEW')
    await co.asset.listForSubmission({ submissionId: id })
    await expect(co.submission.updateDraft({ id, abstract: draftAbstract })).rejects.toThrow(/not found/i)
    await expect(co.submission.getUploadUrl({ submissionId: id, ...file })).rejects.toThrow(/Not authorized/)
    await expect(co.submission.createBlankManuscript({ submissionId: id })).rejects.toThrow(/own DRAFT/)
    await expect(co.asset.getUploadUrl({ submissionId: id, filename: 'f.png', mimeType: 'image/png', assetType: 'FIGURE' })).rejects.toThrow(/Not authorized/)
  })

  it('edit changes the draft and its files, but not the authors, submission or deletion', async () => {
    const { id, give, co } = await paper('DRAFT')
    await give('EDIT')
    expect((await co.submission.updateDraft({ id, abstract: draftAbstract })).abstract).toBe(draftAbstract)
    await co.submission.getUploadUrl({ submissionId: id, ...file })
    await co.asset.getUploadUrl({ submissionId: id, filename: 'f.png', mimeType: 'image/png', assetType: 'FIGURE' })
    await expect(co.submission.updateDraft({ id, coAuthors: [] })).rejects.toThrow(/corresponding author/)
    await expect(co.submission.submit({ id })).rejects.toThrow(/NOT_FOUND/)
    await expect(co.submission.deleteDraft({ id })).rejects.toThrow(/not found/i)
    await expect(co.submission.withdraw({ id })).rejects.toThrow(/Only the author/)
  })

  it('edit does not reach a manuscript that is under review', async () => {
    const { id, give, co } = await paper('PEER_REVIEW')
    await give('EDIT')
    await expect(co.submission.getUploadUrl({ submissionId: id, ...file })).rejects.toThrow(/Not authorized/)
    await prisma.review.create({ data: { submissionId: id, reviewerId: u['reviewer']!.id, status: 'SUBMITTED', confidentialNotes: 'psst' } })
    expect(await co.review.listForSubmission({ submissionId: id })).toEqual([])
    await prisma.submission.update({ where: { id }, data: { status: 'REVISION_REQUIRED' } })
    const [r] = await co.review.listForSubmission({ submissionId: id })
    expect(r).toMatchObject({ reviewer: null, confidentialNotes: null })
    await co.submission.getUploadUrl({ submissionId: id, ...file })
  })

  it('ends when removed, taken off the author list, or authorship is declined', async () => {
    const a = await paper('DRAFT')
    await a.give('EDIT'); await a.give('NONE')
    await expect(a.co.submission.byId({ id: a.id })).rejects.toThrow(/FORBIDDEN/)

    const b = await paper('DRAFT')
    await b.give('EDIT')
    await call('author').submission.updateDraft({ id: b.id, coAuthors: [] })
    await call('author').submission.updateDraft({ id: b.id, coAuthors: [{ name: 'Co', email: u['coauthor']!.email! }] })
    await expect(b.co.submission.byId({ id: b.id })).rejects.toThrow(/FORBIDDEN/)

    const c = await paper('SUBMITTED')
    await c.give('EDIT')
    await c.co.coauthor.respond({ submissionId: c.id, decision: 'DECLINED', note: 'Not me' })
    await expect(c.co.submission.byId({ id: c.id })).rejects.toThrow(/FORBIDDEN/)
    await expect(c.give('VIEW')).rejects.toThrow(/not an author/)
  })

  it('edit makes them assignable as a proof reviewer; view only looks at the proof', async () => {
    const { id, give, co } = await paper('TYPESETTING')
    await prisma.output.create({
      data: { submissionId: id, format: 'PDF_PRINT', engine: 'LATEX', minioKey: 'x.pdf', status: 'COMPLETED', generatedAt: new Date(), preflightReport: { status: 'pass' } },
    })
    await give('VIEW')
    const roles = async () => (await call('section').proofReview.assignableAuthors({ submissionId: id })).map(p => p.role)
    expect(await roles()).toEqual(['AUTHOR'])
    await expect(call('section').proofReview.assign({ submissionId: id, reviewerId: u['coauthor']!.id })).rejects.toThrow(/paper's author/)
    const review = await call('section').proofReview.assign({ submissionId: id, reviewerId: u['author']!.id })
    const correction = { proofReviewId: review.id, kind: 'COMMENT' as const, note: 'Typo' }
    expect((await co.proofReview.workbench({ proofReviewId: review.id })).role.isAuthor).toBe(false)
    await expect(co.proofReview.addCorrection(correction)).rejects.toThrow(/round’s reviewer/)
    await give('EDIT')
    await co.proofReview.addCorrection(correction)
    expect(await roles()).toEqual(['AUTHOR', 'CO_AUTHOR'])
    const theirs = await call('section').proofReview.assign({ submissionId: id, reviewerId: u['coauthor']!.id })
    await co.proofReview.submit({ id: theirs.id, status: 'APPROVED' })
  })
})

describe('research integrity', () => {
  it('publishes notices on published articles only, one retraction at most, shown on the portal', async () => {
    await expect(call('integrity').integrity.createNotice({
      submissionId: s['regularA']!, type: 'CORRECTION', title: 'Fix', body: 'Not yet published here.',
    })).rejects.toThrow(/published/i)
    await call('integrity').integrity.createNotice({
      submissionId: s['published']!, type: 'RETRACTION', title: 'Retraction', body: 'Data could not be verified.',
    })
    await expect(call('integrity').integrity.createNotice({
      submissionId: s['published']!, type: 'RETRACTION', title: 'Again', body: 'Second retraction attempt.',
    })).rejects.toThrow(/already retracted/i)
    const art = await makeCaller(null).portal.article({ tenantSlug, doi: `10.9999/${tag}` })
    expect(art.notices.map(n => n.type)).toEqual(['RETRACTION'])
    await expect(call('finance').integrity.createNotice({
      submissionId: s['published']!, type: 'CORRECTION', title: 'Nope', body: 'Finance cannot do this.',
    })).rejects.toThrow(/FORBIDDEN|role/i)
  })
})

describe('roles without editorial access', () => {
  it('finance, marketing and board members get no submissions', async () => {
    for (const who of ['finance', 'marketing', 'board']) {
      const { submissions } = await call(who).submission.list({})
      expect(submissions).toEqual([])
      await expect(call(who).submission.byId({ id: s['regularA']! })).rejects.toThrow(/FORBIDDEN/i)
    }
  })

  it('finance waives an APC and manages agreements', async () => {
    await call('finance').finance.waive({ submissionId: s['acceptedB']!, reason: 'Low-income country' })
    const rows = await call('finance').finance.invoices({})
    expect(rows.find(r => r.id === s['acceptedB'])?.apcWaiverReason).toBe('Low-income country')
    await call('finance').finance.createAgreement({ name: `Uni ${tag}`, emailDomains: ['uni.edu'], discountPercent: 50 })
    await expect(call('marketing').finance.invoices({})).rejects.toThrow(/FORBIDDEN|role/i)
  })

  it('marketing sees published articles only', async () => {
    const rows = await call('marketing').marketing.published({})
    expect(ids(rows)).toEqual([s['published']])
    await call('marketing').marketing.updateJournalDescription({ publicationId: pubB, description: 'About us' })
  })

  it('board members see statistics but not reviewer data', async () => {
    await call('board').analytics.overview()
    await expect(call('board').analytics.reviewers()).rejects.toThrow(/FORBIDDEN|role/i)
  })

  it('the user directory is for staff only', async () => {
    expect(await call('author').user.list({})).toEqual([])
    expect(await call('board').user.list({})).toEqual([])
    await expect(call('section').tenant.listUsers({})).rejects.toThrow(/FORBIDDEN|role/i)
  })
})
