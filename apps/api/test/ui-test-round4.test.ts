// UI test round 4 (2026-12-19): decisions offered at each stage, copy
// edit due dates and hand-in emails, open author questions before approval,
// typesetting before its stage, the artwork queue, and empty issues.
import { randomUUID } from 'node:crypto'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { QUEUES, decisionsAt, workflowFor } from '@pubflow/types'
import { prisma } from '../src/lib/prisma.js'
import { getMinio, getQueues, makeCaller, registerTestFileForCleanup } from './caller.js'
import { createProofFixture, docxOf, type ApiFixture } from './fixtures.js'

let fx: ApiFixture
let chief: ReturnType<typeof makeCaller>
let production: ReturnType<typeof makeCaller>
let copy: ReturnType<typeof makeCaller>
let productionEmail: string
const teardownSharedConnections = registerTestFileForCleanup()

beforeAll(async () => {
  fx = await createProofFixture('round4')
  const chiefRow = await prisma.user.create({
    data: { tenantId: fx.tenantId, keycloakId: `kc-r4-chief-${randomUUID()}`, email: `chief-${randomUUID().slice(0, 8)}@test.local`, role: 'EDITOR_IN_CHIEF' },
  })
  const prodRow = await prisma.user.create({
    data: { tenantId: fx.tenantId, keycloakId: `kc-r4-prod-${randomUUID()}`, email: `prod-${randomUUID().slice(0, 8)}@test.local`, role: 'PRODUCTION_EDITOR' },
  })
  productionEmail = prodRow.email
  chief      = makeCaller({ id: chiefRow.id, tenantId: fx.tenantId, role: 'EDITOR_IN_CHIEF' })
  production = makeCaller({ id: prodRow.id, tenantId: fx.tenantId, role: 'PRODUCTION_EDITOR' })
  copy       = makeCaller({ id: fx.copyEditorId, tenantId: fx.tenantId, role: 'COPY_EDITOR' })
})
afterAll(async () => {
  await fx.cleanup()
  await teardownSharedConnections()
})

async function paper(status: string, title = `Round 4 paper ${randomUUID().slice(0, 6)}`) {
  return prisma.submission.create({
    data: { tenantId: fx.tenantId, publicationId: fx.publicationId, authorId: fx.authorId, title, keywords: ['k'], status: status as never },
  })
}

async function emailsAbout(submissionId: string) {
  const jobs = await getQueues()[QUEUES.NOTIFICATION].getJobs(['waiting', 'delayed', 'prioritized', 'active', 'completed', 'failed'], 0, 5000)
  return jobs.map(j => j.data as { template: string; to: string[]; data: Record<string, unknown> })
    .filter(d => d.data?.['submissionId'] === submissionId)
}

describe('decisions offered at each stage (OBS-9)', () => {
  it('desk review offers no acceptance, and the refusal names what is allowed', async () => {
    const atDesk = decisionsAt(workflowFor('journal-article'), 'DESK_REVIEW')
    expect(atDesk).toContain('DESK_REJECT')
    expect(atDesk).not.toContain('ACCEPT')
    expect(decisionsAt(workflowFor('journal-article'), 'PEER_REVIEW')).toEqual(expect.arrayContaining(['ACCEPT', 'REJECT']))
    const sub = await paper('DESK_REVIEW')
    await expect(chief.submission.makeDecision({ submissionId: sub.id, decision: 'ACCEPT' } as never))
      .rejects.toThrow(/the decision can only be: .*desk reject/i)
  })
})

describe('copy edit due date and hand-in (OBS-10, OBS-14)', () => {
  it('a due date in the past is refused; a future one is kept and put in the email', async () => {
    const sub = await paper('ACCEPTED')
    await expect(production.copyEdit.assign({ submissionId: sub.id, editorId: fx.copyEditorId, dueDate: new Date(Date.now() - 3 * 86_400_000) }))
      .rejects.toThrow(/in the past/)
    const due = new Date(Date.now() + 7 * 86_400_000)
    const ce = await production.copyEdit.assign({ submissionId: sub.id, editorId: fx.copyEditorId, dueDate: due })
    expect((await prisma.copyEdit.findUniqueOrThrow({ where: { id: ce.id } })).dueDate?.getTime()).toBe(due.getTime())
    const assigned = (await emailsAbout(sub.id)).find(e => e.template === 'COPY_EDIT_ASSIGNED')!
    expect(assigned.data['dueDate']).toBe(due.toISOString())
  })

  it('handing in the edit emails the production editors', async () => {
    const sub = await paper('COPY_EDITING')
    const ce = await prisma.copyEdit.create({ data: { submissionId: sub.id, editorId: fx.copyEditorId, status: 'IN_PROGRESS' } })
    const key = `${fx.tenantId}/${sub.id}/edited-${randomUUID()}.docx`
    await getMinio().putObject(key, docxOf(['Edited text.']), 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')
    await copy.copyEdit.submitEdited({ id: ce.id, minioKey: key, filename: 'edited.docx', comments: 'Two questions still open.' })
    const sent = (await emailsAbout(sub.id)).find(e => e.template === 'COPYEDIT_SUBMITTED')!
    expect(sent.to).toContain(productionEmail)
    expect(sent.data['comments']).toBe('Two questions still open.')
  })
})

describe('open author questions block approval (OBS-16)', () => {
  it('refuses until the questions are answered or resolved', async () => {
    const sub = await paper('COPY_EDITING')
    const ce = await prisma.copyEdit.create({
      data: { submissionId: sub.id, editorId: fx.copyEditorId, status: 'SUBMITTED', editedKey: `${fx.tenantId}/${sub.id}/x.docx` },
    })
    const q = await prisma.authorQuery.create({ data: { submissionId: sub.id, copyEditId: ce.id, question: 'Which year?', status: 'OPEN', number: 1 } })
    await expect(production.copyEdit.approve({ id: ce.id } as never)).rejects.toThrow(/has not answered/)
    await prisma.authorQuery.update({ where: { id: q.id }, data: { status: 'RESOLVED' } })
    await expect(production.copyEdit.approve({ id: ce.id } as never)).rejects.not.toThrow(/has not answered/)
  })
})

describe('typesetting waits for its stage (OBS-20)', () => {
  it('a typesetter cannot make outputs while the paper is still at copyediting', async () => {
    const sub = await paper('COPY_EDITING')
    const typesetter = makeCaller({ id: fx.typesetterId, tenantId: fx.tenantId, role: 'TYPESETTER' })
    await expect(typesetter.typesetting.triggerJob({ submissionId: sub.id, engine: 'PANDOC', outputFormat: 'HTML' }))
      .rejects.toThrow(/reaches the typesetting stage/)
  })
})

describe('artwork queue (OBS-18)', () => {
  it('leaves out papers still in review or revision', async () => {
    const inRevision = await paper('REVISION_REQUIRED')
    const inProduction = await paper('ARTWORK_PROCESSING')
    for (const s of [inRevision, inProduction]) {
      await prisma.asset.create({
        data: { submissionId: s.id, assetType: 'FIGURE', filename: 'fig01.png', mimeType: 'image/png', minioKey: `${fx.tenantId}/${s.id}/fig01.png`, fileSizeBytes: 10, uploadedById: fx.authorId, status: 'PENDING' },
      })
    }
    const { assets } = await production.asset.listAll({ inProgressOnly: true, limit: 100 })
    const ids = assets.map((a: { submission: { id: string } }) => a.submission.id)
    expect(ids).toContain(inProduction.id)
    expect(ids).not.toContain(inRevision.id)
  })
})

describe('empty issues (OBS-23)', () => {
  it('publishing an issue with no articles is refused', async () => {
    const issue = await prisma.issue.create({ data: { publicationId: fx.publicationId, volume: 1, number: 99, year: 2026 } })
    await expect(chief.issue.publish({ id: issue.id })).rejects.toThrow(/has no submissions/)
  })
})
