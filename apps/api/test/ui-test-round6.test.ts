// UI test round 6 (2026-12-23): another revision round from Revised, no
// duplicate version on approving an editor-saved copy edit, who decides
// proof corrections and conflicting ones, bots on a revision, and the DOI
// deposit's links.
import { randomUUID } from 'node:crypto'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { QUEUES, decisionsAt, workflowFor } from '@pubflow/types'
import { prisma } from '../src/lib/prisma.js'
import { getMinio, getQueues, makeCaller, registerTestFileForCleanup } from './caller.js'
import { createProofFixture, docxOf, type ApiFixture } from './fixtures.js'
import { dispatchStageBots } from '../src/lib/bot-dispatch.js'

let fx: ApiFixture
let chief: ReturnType<typeof makeCaller>
let production: ReturnType<typeof makeCaller>
const teardownSharedConnections = registerTestFileForCleanup()

beforeAll(async () => {
  fx = await createProofFixture('round6')
  const mk = (role: 'EDITOR_IN_CHIEF' | 'PRODUCTION_EDITOR') => prisma.user.create({
    data: { tenantId: fx.tenantId, keycloakId: `kc-r6-${role}-${randomUUID()}`, email: `${role.toLowerCase()}-${randomUUID().slice(0, 8)}@test.local`, role },
  })
  chief = makeCaller({ id: (await mk('EDITOR_IN_CHIEF')).id, tenantId: fx.tenantId, role: 'EDITOR_IN_CHIEF' })
  production = makeCaller({ id: (await mk('PRODUCTION_EDITOR')).id, tenantId: fx.tenantId, role: 'PRODUCTION_EDITOR' })
})
afterAll(async () => {
  await fx.cleanup()
  await teardownSharedConnections()
})

const paper = (status: string, extra: Record<string, unknown> = {}) => prisma.submission.create({
  data: { tenantId: fx.tenantId, publicationId: fx.publicationId, authorId: fx.authorId, title: `Round 6 ${randomUUID().slice(0, 6)}`, keywords: ['k'], status: status as never, ...extra },
})

describe('another revision round (OBS-32)', () => {
  it('Revised offers minor and major revision, up to the 3-round cap', async () => {
    expect(decisionsAt(workflowFor('journal-article'), 'REVISED')).toEqual(expect.arrayContaining(['MINOR_REVISION', 'MAJOR_REVISION', 'ACCEPT', 'REJECT']))
    const second = await paper('REVISED', { revisionRound: 1 })
    await chief.submission.makeDecision({ submissionId: second.id, decision: 'MINOR_REVISION', notes: 'One more pass.' })
    const after = await prisma.submission.findUniqueOrThrow({ where: { id: second.id } })
    expect(after).toMatchObject({ status: 'REVISION_REQUIRED', revisionRound: 2 })
    const capped = await paper('REVISED', { revisionRound: 3 })
    await expect(chief.submission.makeDecision({ submissionId: capped.id, decision: 'MAJOR_REVISION' })).rejects.toThrow(/maximum allowed/)
  })
})

describe('approving a copy edit saved in the editor (OBS-33)', () => {
  it('approves that version instead of copying it', async () => {
    const sub = await paper('COPY_EDITING')
    const key = `${fx.tenantId}/${sub.id}/editor-${randomUUID()}.docx`
    await getMinio().putObject(key, docxOf(['Edited.']), 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')
    await prisma.manuscript.create({ data: { submissionId: sub.id, version: 4, isLatest: true, format: 'DOCX', minioKey: key, minioPath: key, fileSizeBytes: 100, uploadedById: fx.copyEditorId, source: 'editor' } })
    const ce = await prisma.copyEdit.create({ data: { submissionId: sub.id, editorId: fx.copyEditorId, status: 'SUBMITTED', editedKey: key } })
    const r = await production.copyEdit.approve({ id: ce.id })
    expect(r.version).toBe(4)
    expect(await prisma.manuscript.count({ where: { submissionId: sub.id } })).toBe(1)
    expect((await prisma.submission.findUniqueOrThrow({ where: { id: sub.id } })).status).toBe('ARTWORK_PROCESSING')
  })
})

describe('deciding proof corrections (OBS-36)', () => {
  async function twoRounds() {
    const sub = await paper('PROOF_REVIEW')
    const readerRound = await prisma.proofReview.create({ data: { submissionId: sub.id, reviewerId: fx.proofReaderId } })
    const authorRound = await prisma.proofReview.create({ data: { submissionId: sub.id, reviewerId: fx.authorId } })
    const mark = (round: string, by: string, newText: string) => prisma.proofCorrection.create({
      data: { proofReviewId: round, submissionId: sub.id, markedById: by, kind: 'REPLACE', targetText: 'Rainwater Harvesting', newText },
    })
    return { sub, readerRound, authorRound, byReader: await mark(readerRound.id, fx.proofReaderId, 'Rain-water harvesting'), byAuthor: await mark(authorRound.id, fx.authorId, 'Rainwater harvesting') }
  }

  it('a proofreader marks corrections but does not decide them', async () => {
    const { byReader } = await twoRounds()
    const reader = makeCaller({ id: fx.proofReaderId, tenantId: fx.tenantId, role: 'PROOF_READER' })
    await expect(reader.proofReview.setCorrectionStatus({ correctionId: byReader.id, status: 'ACCEPTED' })).rejects.toThrow(/Only production staff/)
  })

  it('two different changes to the same words: the workbench warns, and only one can be accepted', async () => {
    const { readerRound, byReader, byAuthor } = await twoRounds()
    const wb = await production.proofReview.workbench({ proofReviewId: readerRound.id })
    expect(wb.conflicts[byReader.id]).toEqual([expect.objectContaining({ newText: 'Rainwater harvesting', status: 'OPEN' })])
    await production.proofReview.setCorrectionStatus({ correctionId: byAuthor.id, status: 'ACCEPTED' })
    await expect(production.proofReview.setCorrectionStatus({ correctionId: byReader.id, status: 'ACCEPTED' }))
      .rejects.toThrow(/already changes “Rainwater Harvesting” differently/)
  })
})

describe('bots on a revision (OBS-31)', () => {
  it('screening, similarity and ethics run again', async () => {
    const sub = await paper('REVISED')
    await dispatchStageBots(prisma, getQueues(), sub.id, 'REVISED')
    const editorial = await getQueues()[QUEUES.EDITORIAL].getJobs(['waiting', 'delayed', 'prioritized', 'active', 'completed', 'failed'], 0, 5000)
    const types = editorial.filter(j => j.data?.submissionId === sub.id).map(j => j.data.type)
    expect(types).toEqual(expect.arrayContaining(['SCREENING', 'SIMILARITY']))
    const compliance = await getQueues()[QUEUES.COMPLIANCE].getJobs(['waiting', 'delayed', 'prioritized', 'active', 'completed', 'failed'], 0, 5000)
    expect(compliance.some(j => j.data?.submissionId === sub.id && j.data.type === 'ETHICS')).toBe(true)
  })
})

describe('DOI deposit links (OBS-28)', () => {
  it("an article's page shows the DOI it was registered under and where it points", async () => {
    const sub = await paper('PUBLISHED', { doi: '10.5555/r6.1' })
    await prisma.integrationCall.create({
      data: {
        tenantId: fx.tenantId, service: 'crossref', mode: 'mock', operation: 'deposit', subjectType: 'submission', subjectId: sub.id, submissionId: sub.id, status: 'SUCCEEDED',
        request: { dois: ['10.5555/r6.1', '10.5555/other'], articles: [{ doi: '10.5555/r6.1', resourceUrl: 'https://x.test/t/articles/10.5555/r6.1' }, { doi: '10.5555/other', resourceUrl: 'https://x.test/t/articles/10.5555/other' }] },
      },
    })
    const editor = makeCaller({ id: fx.editorId, tenantId: fx.tenantId, role: 'SECTION_EDITOR' })
    const [call] = await editor.integration.forSubject({ submissionId: sub.id })
    expect(call!.registered).toEqual([{ doi: '10.5555/r6.1', resourceUrl: 'https://x.test/t/articles/10.5555/r6.1' }])
  })
})
