// UI test round 11 (2026-12-24): DEF-23. A copy editor could read every paper
// in the organisation through the API (drafts, papers under review, screening
// and similarity reports, APC waivers, manuscript records). In-house
// production staff are now limited to papers in production, with the
// editorial reports hidden, and copy editors and proofreaders, in-house or a
// vendor's, see only the papers given to them.
import { randomUUID } from 'node:crypto'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { prisma } from '../src/lib/prisma.js'
import { makeCaller, registerTestFileForCleanup } from './caller.js'
import { createProofFixture, type ApiFixture } from './fixtures.js'

let fx: ApiFixture
const teardownSharedConnections = registerTestFileForCleanup()
const s: Record<string, string> = {}
let typesetterId = ''

const paper = (label: string, status: string) => prisma.submission.create({
  data: {
    tenantId: fx.tenantId, publicationId: fx.publicationId, authorId: fx.authorId, title: `Round 11 ${label} ${randomUUID().slice(0, 6)}`, status: status as never,
    screeningReport: { status: 'pass' }, similarityReport: { score: 12 }, apcWaiverReason: 'Low-income country',
  },
}).then(r => { s[label] = r.id; return r })

beforeAll(async () => {
  fx = await createProofFixture('round11')
  // The fixture's own paper would muddy "sees only"; keep it out of the lists.
  await prisma.submission.update({ where: { id: fx.submissionId }, data: { status: 'DRAFT' } })
  await paper('draft', 'DRAFT')
  await paper('review', 'PEER_REVIEW')
  await paper('mine', 'COPY_EDITING')
  await paper('notMine', 'COPY_EDITING')
  await paper('proofMine', 'PROOF_REVIEW')
  await paper('proofNotMine', 'PROOF_REVIEW')
  await paper('published', 'PUBLISHED')
  await prisma.copyEdit.create({ data: { submissionId: s['mine']!, editorId: fx.copyEditorId } })
  await prisma.proofReview.create({ data: { submissionId: s['proofMine']!, reviewerId: fx.proofReaderId } })
  for (const id of Object.values(s)) {
    await prisma.manuscript.create({
      data: { submissionId: id, format: 'DOCX', minioPath: `s3://x/${id}.docx`, minioKey: `${fx.tenantId}/${id}/v1.docx`, fileSizeBytes: 10, version: 1, isLatest: true },
    })
  }
  const t = await prisma.user.create({
    data: { tenantId: fx.tenantId, keycloakId: `kc-r11-${randomUUID()}`, email: `ts-${randomUUID().slice(0, 8)}@test.local`, role: 'TYPESETTER' },
  })
  typesetterId = t.id
})
afterAll(async () => {
  await prisma.submission.deleteMany({ where: { id: { in: Object.values(s) } } }).catch(() => {})
  await fx.cleanup()
  await teardownSharedConnections()
})

const copyEditor = () => makeCaller({ id: fx.copyEditorId, tenantId: fx.tenantId, role: 'COPY_EDITOR' })
const proofReader = () => makeCaller({ id: fx.proofReaderId, tenantId: fx.tenantId, role: 'PROOF_READER' })
const typesetter = () => makeCaller({ id: typesetterId, tenantId: fx.tenantId, role: 'TYPESETTER' })
const listed = async (c: ReturnType<typeof makeCaller>) =>
  (await c.submission.list({ limit: 100 })).submissions.map((x: { id: string }) => x.id).filter((id: string) => Object.values(s).includes(id)).sort()

describe('DEF-23: what production staff can read', () => {
  it('a copy editor lists and opens only the papers given to them', async () => {
    expect(await listed(copyEditor())).toEqual([s['mine']])
    for (const label of ['draft', 'review', 'notMine', 'proofMine', 'published']) {
      await expect(copyEditor().submission.byId({ id: s[label]! })).rejects.toThrow(/NOT_FOUND|not found/i)
      await expect(copyEditor().submission.getManuscriptVersions({ submissionId: s[label]! })).rejects.toThrow(/NOT_FOUND|not found/i)
    }
  })

  it('on their own paper, the editorial reports and APC waiver stay hidden', async () => {
    const mine = await copyEditor().submission.byId({ id: s['mine']! }) as Record<string, unknown>
    expect(mine.id).toBe(s['mine'])
    expect(mine.screeningReport).toBeNull()
    expect(mine.similarityReport).toBeNull()
    expect(mine.apcWaiverReason).toBeNull()
    expect(mine.reviews ?? []).toEqual([])
  })

  it('a proofreader sees only the papers with their proof round', async () => {
    expect(await listed(proofReader())).toEqual([s['proofMine']])
    await expect(proofReader().submission.byId({ id: s['proofNotMine']! })).rejects.toThrow(/NOT_FOUND|not found/i)
    await expect(proofReader().submission.byId({ id: s['review']! })).rejects.toThrow(/NOT_FOUND|not found/i)
  })

  it('a typesetter sees papers in production, but no drafts, reviews or reports', async () => {
    const seen = await listed(typesetter())
    expect(seen).toEqual([s['mine'], s['notMine'], s['proofMine'], s['proofNotMine']].sort())
    await expect(typesetter().submission.byId({ id: s['draft']! })).rejects.toThrow(/NOT_FOUND|not found/i)
    await expect(typesetter().submission.byId({ id: s['review']! })).rejects.toThrow(/NOT_FOUND|not found/i)
    const one = await typesetter().submission.byId({ id: s['notMine']! }) as Record<string, unknown>
    expect(one.screeningReport).toBeNull()
    expect(one.apcWaiverReason).toBeNull()
  })
})
