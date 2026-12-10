// Article alert sign-up, and what follows a published notice.
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest'
import { QUEUES } from '@pubflow/types'
import { prisma } from '../src/lib/prisma.js'
import { announceNotice, depositNotice } from '../src/lib/notices.js'
import { buildDepositXml } from '../src/lib/crossref.js'
import { getQueues, makeCaller, registerTestFileForCleanup } from './caller.js'
import { createProofFixture, type ApiFixture } from './fixtures.js'

const teardownSharedConnections = registerTestFileForCleanup()
let fx: ApiFixture, publicationId: string, tenantSlug: string
const email = `reader-${Date.now()}@test.local`

beforeAll(async () => {
  fx = await createProofFixture('alerts')
  const sub = await prisma.submission.findUniqueOrThrow({ where: { id: fx.submissionId }, select: { publicationId: true, tenant: { select: { slug: true } } } })
  publicationId = sub.publicationId; tenantSlug = sub.tenant.slug
  await prisma.publication.update({ where: { id: publicationId }, data: { status: 'ACTIVE' } })
})
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals() })
afterAll(async () => {
  for (const j of await getQueues()[QUEUES.NOTIFICATION].getJobs(['waiting', 'delayed', 'prioritized']))
    if (JSON.stringify(j?.data ?? {}).includes(email)) await j.remove().catch(() => {})
  await fx.cleanup()
  await teardownSharedConnections()
})

describe('alert sign-up', () => {
  const anyone = () => makeCaller(null)
  const row = () => prisma.alertSubscription.findFirst({ where: { publicationId, email } })
  const signUp = (extra = {}) => anyone().alerts.subscribe({ tenantSlug, publicationId, email, ...extra })

  it('waits for confirmation, and looks the same whoever asks', async () => {
    expect(await signUp({ email: ` ${email.toUpperCase()} ` })).toEqual({ ok: true })
    const first = (await row())!
    expect(first.confirmedAt).toBeNull()
    expect(await signUp()).toEqual({ ok: true })
    expect((await row())!.requestedAt).toEqual(first.requestedAt) // no second email yet
  })

  it('a stranger cannot change a confirmed one', async () => {
    await anyone().alerts.confirm({ token: (await row())!.token })
    expect((await row())!.confirmedAt).toBeTruthy()
    await signUp({ frequency: 'DAILY' })
    expect((await row())!.frequency).toBe('WEEKLY')
  })

  it('checks the journal and the link', async () => {
    await expect(signUp({ tenantSlug: 'nowhere' })).rejects.toThrow('Journal not found')
    await expect(anyone().alerts.confirm({ token: 'a'.repeat(64) })).rejects.toThrow('expired')
  })

  it('unsubscribing forgets the address', async () => {
    const { token } = (await row())!
    await anyone().alerts.unsubscribe({ token })
    expect(await row()).toBeNull()
    expect(await anyone().alerts.unsubscribe({ token })).toEqual({ ok: true })
  })
})

describe('notices', () => {
  let noticeId: string
  beforeAll(async () => {
    await prisma.submission.update({
      where: { id: fx.submissionId },
      data: { status: 'PUBLISHED', doi: `10.5555/alerts.${fx.submissionId.slice(0, 8)}`, coAuthors: [{ name: 'A', email: 'Co@Test.local' }, { name: 'B', email: 'not an address' }, null] },
    })
    noticeId = (await prisma.articleNotice.create({
      data: { submissionId: fx.submissionId, type: 'RETRACTION', title: 'Retraction', body: 'Data could not be verified.', createdById: fx.copyEditorId },
    })).id
  })

  it('tells the author and co-authors', async () => {
    const add = vi.fn()
    await announceNotice(prisma, { add } as never, noticeId)
    const author = await prisma.user.findUniqueOrThrow({ where: { id: fx.authorId } })
    const job = add.mock.calls[0]![1]
    expect(job.template).toBe('NOTICE_PUBLISHED')
    expect(job.to).toEqual(expect.arrayContaining([author.email.toLowerCase(), 'co@test.local']))
    expect(job.to).not.toContain('not an address')
  })

  it('goes to Crossref once everything is set up', async () => {
    const tenantId = fx.tenantId
    const saved = async () => prisma.articleNotice.findUniqueOrThrow({ where: { id: noticeId } })
    await depositNotice(prisma, noticeId)
    expect((await saved()).crossref).toBeNull() // no DOIs at this publisher
    const settings = { enableDoiRegistration: true, doiPrefix: '10.5555', crossrefLoginId: 'x', crossrefLoginPassword: 'y' }
    await prisma.tenantSettings.upsert({ where: { tenantId }, create: { tenantId, ...settings }, update: settings })
    vi.stubEnv('APP_URL', 'https://x.test')
    vi.stubEnv('CROSSMARK_POLICY_DOI', '')
    const fetchMock = vi.fn(async (_url: string, _init: { body: FormData }) => new Response('Your batch was successfully received'))
    vi.stubGlobal('fetch', fetchMock)
    await depositNotice(prisma, noticeId)
    expect((await saved()).crossref).toBe('NOT_SET_UP')
    expect(fetchMock).not.toHaveBeenCalled()

    vi.stubEnv('CROSSMARK_POLICY_DOI', '10.5555/policy')
    vi.stubEnv('CROSSREF_TEST_MODE', 'true')
    await depositNotice(prisma, noticeId)
    const n = await saved()
    expect(n.crossref).toBe('SENT')
    expect(n.doi).toMatch(/^10\.5555\/\d{4}\.n[0-9a-f]{8}$/)
    expect(fetchMock.mock.calls[0]![0]).toContain('test.crossref.org')
    const xml = await (fetchMock.mock.calls[0]![1].body.get('fname') as Blob).text()
    expect(xml).toContain('<update type="retraction"')
    expect(xml).toContain(`#notice-${noticeId}`)
  })

  it('an ordinary article has no Crossmark', () => {
    const article = { doi: '10.1/a', title: 'T', firstName: 'A', lastName: 'B', coAuthors: [], resourceUrl: 'https://x', pubDate: new Date() }
    expect(buildDepositXml({ doiPrefix: '10.1', journalTitle: 'J', year: 2026, articles: [article] }, new Date(), 'a@b.c')).not.toContain('crossmark')
  })
})
