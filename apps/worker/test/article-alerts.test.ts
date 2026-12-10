// Article alerts: who gets what, and when.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { randomBytes } from 'node:crypto'
import { prisma } from '../src/lib/prisma.js'
import { sendArticleAlerts } from '../src/processors/article-alerts.js'
import { createFixture, type Fixture } from './helpers.js'

const DAY = 86_400_000
const NOW = new Date('2026-06-15T08:00:00Z')
const ago = (days: number) => new Date(NOW.getTime() - days * DAY)

describe('article alerts', () => {
  let f: Fixture
  beforeAll(async () => {
    f = await createFixture('alerts')
    await prisma.submission.update({ where: { id: f.submissionId }, data: { status: 'PUBLISHED', publishedAt: ago(3), coAuthors: [{ name: 'Ada Lee' }] } })
  })
  afterAll(async () => { await f.cleanup() })

  async function run(subscription: { frequency?: 'DAILY' | 'WEEKLY'; confirmedAt?: Date | null; lastSentAt?: Date; requestedAt?: Date }) {
    await prisma.alertSubscription.deleteMany({ where: { publicationId: f.publicationId } })
    await prisma.alertSubscription.create({
      data: { publicationId: f.publicationId, email: 'reader@test.local', token: randomBytes(32).toString('hex'), confirmedAt: ago(30), ...subscription },
    })
    const add = vi.fn()
    await sendArticleAlerts({ add } as never, NOW, 'https://x.test', { publicationId: f.publicationId })
    return add.mock.calls.map(c => c[1])
  }

  it('sends what came out since the last one', async () => {
    const [mail] = await run({ lastSentAt: ago(7) })
    expect(mail).toMatchObject({ to: ['reader@test.local'], template: 'ARTICLE_ALERT' })
    expect(mail.data.articles).toHaveLength(1)
    expect(mail.data.articles[0].authors).toBe('Ada Lee')
    expect(mail.data.articles[0].url).toMatch(/^https:\/\/x\.test\/tenant-alerts/)
    expect((await prisma.alertSubscription.findFirstOrThrow({ where: { publicationId: f.publicationId } })).lastSentAt).toEqual(NOW)
  })

  it('keeps to the frequency asked for', async () => {
    expect(await run({ frequency: 'WEEKLY', lastSentAt: ago(5) })).toHaveLength(0)
    expect(await run({ frequency: 'DAILY', lastSentAt: ago(5) })).toHaveLength(1)
  })

  it('says nothing when there is nothing new', async () => {
    expect(await run({ frequency: 'DAILY', lastSentAt: ago(2) })).toHaveLength(0)
    expect(await run({ confirmedAt: ago(1) })).toHaveLength(0)
  })

  it('never writes to an unconfirmed address, and forgets it after a week', async () => {
    const left = () => prisma.alertSubscription.count({ where: { publicationId: f.publicationId } })
    expect(await run({ confirmedAt: null, requestedAt: ago(2) })).toHaveLength(0)
    expect(await left()).toBe(1)
    await run({ confirmedAt: null, requestedAt: ago(8) })
    expect(await left()).toBe(0)
  })

  it('includes retractions', async () => {
    await prisma.articleNotice.create({
      data: { submissionId: f.submissionId, type: 'RETRACTION', title: 'Retraction', body: 'Data.', createdById: f.editorId, publishedAt: ago(1) },
    })
    const [mail] = await run({ frequency: 'DAILY', lastSentAt: ago(2) })
    expect(mail.data.articles).toEqual([])
    expect(mail.data.notices[0]).toMatchObject({ type: 'RETRACTION' })
  })
})
