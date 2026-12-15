// L5: every stage sends its own email, vendor staff only hear about their
// journals, and production setup roles edit the wording per journal.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { EMAIL_TEMPLATE_KEYS, QUEUES } from '@pubflow/types'
import { prisma } from '../src/lib/prisma.js'
import { dispatchStageBots } from '../src/lib/bot-dispatch.js'
import { getQueues, makeCaller, registerTestFileForCleanup } from './caller.js'
import { createProofFixture, type ApiFixture } from './fixtures.js'

let fx: ApiFixture
let vendorId: string, otherVendorId: string
const queues = getQueues()
const teardownSharedConnections = registerTestFileForCleanup()
const emails: Record<string, string> = {}

const user = (tenantId: string, role: string, label: string, vendor?: string) =>
  prisma.user.create({
    data: { tenantId, role: role as never, keycloakId: `kc-mail-${label}-${tenantId}`, email: `${label}-${tenantId.slice(0, 8)}@test.local`, vendorId: vendor ?? null },
  })

beforeAll(async () => {
  fx = await createProofFixture('mail')
  vendorId = (await prisma.vendor.create({ data: { tenantId: fx.tenantId, name: 'Ours' } })).id
  otherVendorId = (await prisma.vendor.create({ data: { tenantId: fx.tenantId, name: 'Theirs' } })).id
  await prisma.publication.update({ where: { id: fx.publicationId }, data: { vendorId } })
  for (const [label, role, vendor] of [
    ['ourts', 'TYPESETTER', vendorId], ['theirts', 'TYPESETTER', otherVendorId],
    ['pe', 'PRODUCTION_EDITOR', undefined], ['eic', 'EDITOR_IN_CHIEF', undefined],
    ['ce2', 'COPY_EDITOR', otherVendorId],
  ] as const) {
    emails[label] = (await user(fx.tenantId, role, label, vendor)).email
  }
  emails['ts'] = (await prisma.user.findUniqueOrThrow({ where: { id: fx.typesetterId } })).email
  emails['ce'] = (await prisma.user.findUniqueOrThrow({ where: { id: fx.copyEditorId } })).email
})
afterAll(async () => {
  await prisma.user.updateMany({ where: { tenantId: fx.tenantId }, data: { vendorId: null } })
  await fx.cleanup()
  await teardownSharedConnections()
})

/** Notification jobs about this submission, removed from the queue. */
async function takeEmails() {
  const jobs = await queues[QUEUES.NOTIFICATION].getJobs(['waiting', 'delayed', 'prioritized'], 0, 200)
  const mine = jobs.filter(j => (j.data as { data?: { submissionId?: string } }).data?.submissionId === fx.submissionId)
  for (const j of mine) await j.remove()
  return mine.map(j => j.data as { template: string; to: string[] })
}

describe('stage emails', () => {
  it('typesetters get the typesetting email, not the copyediting one, and only for their vendor’s journals', async () => {
    await takeEmails()
    await dispatchStageBots(prisma, queues, fx.submissionId, 'TYPESETTING')
    const sent = await takeEmails()
    expect(sent.map(s => s.template)).toEqual(['TYPESETTING_READY'])
    expect(sent[0]!.to.sort()).toEqual([emails['ourts'], emails['ts']].sort())
  })

  it('copy editors are told a paper is waiting for copyediting', async () => {
    await dispatchStageBots(prisma, queues, fx.submissionId, 'COPY_EDITING')
    const sent = await takeEmails()
    expect(sent.map(s => s.template)).toEqual(['COPYEDIT_READY'])
    expect(sent[0]!.to).toEqual([emails['ce']]) // not the other vendor's copy editor
  })

  it('an approved proof tells the chief and production editors', async () => {
    await dispatchStageBots(prisma, queues, fx.submissionId, 'APPROVED')
    const sent = await takeEmails()
    expect(sent.map(s => s.template)).toEqual(['PROOF_APPROVED'])
    expect(sent[0]!.to.sort()).toEqual([emails['eic'], emails['pe']].sort())
  })
})

describe('editing the wording', () => {
  let pe: ReturnType<typeof makeCaller>
  beforeAll(async () => {
    const u = await prisma.user.findFirstOrThrow({ where: { tenantId: fx.tenantId, role: 'PRODUCTION_EDITOR' } })
    pe = makeCaller({ id: u.id, role: 'PRODUCTION_EDITOR', tenantId: fx.tenantId, email: u.email } as never)
  })

  it('is for production setup roles only', async () => {
    const ce = makeCaller({ id: fx.copyEditorId, role: 'COPY_EDITOR', tenantId: fx.tenantId, email: emails['ce'] } as never)
    await expect(ce.emailTemplate.list({ publicationId: fx.publicationId })).rejects.toThrow(/production setup/)
    await expect(ce.emailTemplate.save({ publicationId: fx.publicationId, key: 'PUBLISHED', subject: 'x', body: 'y' })).rejects.toThrow(/production setup/)
  })

  it('saves a journal’s own wording, replaces it on the next save, and resets it', async () => {
    const first = await pe.emailTemplate.save({ publicationId: fx.publicationId, key: 'PUBLISHED', subject: 'Out now: {{title}}', body: '# Hooray\r\n\r\n{{title}}' })
    expect(first.body).toBe('# Hooray\n\n{{title}}')
    await pe.emailTemplate.save({ publicationId: fx.publicationId, key: 'PUBLISHED', subject: 'Live: {{title}}', body: '{{title}}' })
    await pe.emailTemplate.save({ key: 'PUBLISHED', subject: 'Org', body: 'Org body' })
    const { templates, custom } = await pe.emailTemplate.list({ publicationId: fx.publicationId })
    expect(templates).toHaveLength(EMAIL_TEMPLATE_KEYS.length)
    expect(custom.filter(c => c.key === 'PUBLISHED').map(c => [c.publicationId ? 'journal' : 'org', c.subject]).sort())
      .toEqual([['journal', 'Live: {{title}}'], ['org', 'Org']])
    expect(await pe.emailTemplate.reset({ publicationId: fx.publicationId, key: 'PUBLISHED' })).toEqual({ removed: 1 })
    expect((await pe.emailTemplate.list({ publicationId: fx.publicationId })).custom.map(c => c.subject)).toEqual(['Org'])
  })

  it('refuses wording with unknown variables, in plain words', async () => {
    await expect(pe.emailTemplate.save({ publicationId: fx.publicationId, key: 'PUBLISHED', subject: 'Hi {{name}}', body: 'x' }))
      .rejects.toThrow('{{name}} is not a variable of this email.')
  })

  it('cannot touch another organisation’s journal', async () => {
    const theirs = await prisma.publication.create({ data: { tenantId: fx.outsiderTenantId, title: `Theirs ${fx.tenantId}` } })
    await expect(pe.emailTemplate.save({ publicationId: theirs.id, key: 'PUBLISHED', subject: 'x', body: 'y' })).rejects.toThrow('Journal not found')
    await expect(pe.emailTemplate.list({ publicationId: theirs.id })).rejects.toThrow('Journal not found')
  })
})
