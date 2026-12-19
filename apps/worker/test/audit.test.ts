// X7: every job a tool runs is recorded with the tool and its version, so
// any change in a final PDF can be traced to who or what made it.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { Job } from 'bullmq'
import { prisma } from '../src/lib/prisma.js'
import { audited, WORKER_VERSION } from '../src/lib/audit.js'
import { createFixture, type Fixture } from './helpers.js'

let f: Fixture
let outputId: string
beforeAll(async () => {
  f = await createFixture('audit')
  outputId = (await prisma.output.create({ data: { submissionId: f.submissionId, format: 'PDF_PRINT', engine: 'LATEX', minioKey: 'o/x.pdf' } })).id
})
afterAll(async () => {
  await prisma.auditEvent.deleteMany({ where: { tenantId: f.tenantId } })
  await f.cleanup()
})

const job = (data: Record<string, unknown>, attemptsMade = 0, attempts = 1) =>
  ({ name: 'test-job', data, attemptsMade, opts: { attempts } }) as unknown as Job
const toolEvents = () => prisma.auditEvent.findMany({ where: { submissionId: f.submissionId, actorType: 'TOOL' }, orderBy: { createdAt: 'asc' } })

describe('tool runs', () => {
  it('records a finished job with the tool, its version, the article and what it made', async () => {
    const run = audited('latex', async () => ({ id: 'made-1' }))
    expect(await run(job({ type: 'LATEX', outputId, inputMinioKey: 'secret/path.docx' }))).toEqual({ id: 'made-1' })
    const [e] = await toolEvents()
    expect(e).toMatchObject({
      tenantId: f.tenantId, actorType: 'TOOL', tool: 'latex/LATEX', toolVersion: WORKER_VERSION,
      action: 'job', ok: true, ids: { outputId, resultId: 'made-1' }, details: { type: 'LATEX', job: 'test-job' },
    })
    expect(JSON.stringify(e)).not.toContain('secret/path.docx')
  })

  it('records a failure once, when no retries are left, and still fails the job', async () => {
    const run = audited('copyedit', async () => { throw new Error('LanguageTool unreachable') })
    await expect(run(job({ type: 'COPYEDIT', submissionId: f.submissionId }, 0, 3))).rejects.toThrow('unreachable')
    expect((await toolEvents()).filter(e => !e.ok)).toHaveLength(0)
    await expect(run(job({ type: 'COPYEDIT', submissionId: f.submissionId }, 2, 3))).rejects.toThrow('unreachable')
    const failed = (await toolEvents()).filter(e => !e.ok)
    expect(failed.map(e => [e.tool, e.error])).toEqual([['copyedit/COPYEDIT', 'LanguageTool unreachable']])
  })

  it('notes which email went out and to how many, not the addresses', async () => {
    await audited('notification', async () => undefined)(job({ type: 'NOTIFICATION', template: 'PROOF_READY', to: ['a@x.test', 'b@x.test'], data: {} , submissionId: f.submissionId }))
    const e = (await toolEvents()).find(x => x.tool === 'notification/NOTIFICATION')!
    expect(e.details).toMatchObject({ template: 'PROOF_READY', recipients: 2 })
    expect(JSON.stringify(e)).not.toContain('a@x.test')
  })

  it('places an email in its organisation from what it is about, as email jobs carry it (job.data.data)', async () => {
    await audited('notification', async () => undefined)(job({ type: 'NOTIFICATION', template: 'REVIEW_DECLINED', to: [], data: { submissionId: f.submissionId, reason: 'private words' } }))
    const e = (await toolEvents()).find(x => x.details && (x.details as { template?: string }).template === 'REVIEW_DECLINED')!
    expect(e).toMatchObject({ tenantId: f.tenantId, submissionId: f.submissionId, ok: true })
    expect(JSON.stringify(e)).not.toContain('private words')
  })

  it('records platform jobs that belong to no organisation', async () => {
    await audited('scheduler', async () => 3)(job({ type: 'REVIEW_REMINDER_CHECK' }))
    const e = await prisma.auditEvent.findFirstOrThrow({ where: { tool: 'scheduler/REVIEW_REMINDER_CHECK' }, orderBy: { createdAt: 'desc' } })
    expect(e.tenantId).toBeNull()
    await prisma.auditEvent.delete({ where: { id: e.id } })
  })
})

it('traces a final PDF to who and what made it', async () => {
  // A person's change (API) and the tool run that produced the PDF.
  await prisma.auditEvent.create({ data: { tenantId: f.tenantId, submissionId: f.submissionId, actorType: 'USER', actorId: f.copyEditorId, actorEmail: 'ce@x.test', actorRole: 'COPY_EDITOR', action: 'manuscript.editedInOnlyOffice', ids: { manuscriptId: 'm2' } } })
  await audited('latex', async () => ({ id: outputId }))(job({ type: 'LATEX', outputId }))
  const trail = await prisma.auditEvent.findMany({ where: { submissionId: f.submissionId, ok: true }, orderBy: { createdAt: 'asc' } })
  const made = trail.filter(e => (e.ids as Record<string, unknown>)['outputId'] === outputId)
  expect(made.at(-1)).toMatchObject({ tool: 'latex/LATEX', toolVersion: WORKER_VERSION })
  const before = trail.slice(0, trail.indexOf(made.at(-1)!))
  expect(before.some(e => e.actorType === 'USER' && e.actorRole === 'COPY_EDITOR' && e.action === 'manuscript.editedInOnlyOffice')).toBe(true)
})
