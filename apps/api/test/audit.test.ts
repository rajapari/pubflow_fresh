// X7: every change a person makes is recorded and readable by the
// organisation's admins (never their own papers' reviewers).
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { prisma } from '../src/lib/prisma.js'
import { auditEvent } from '../src/lib/audit.js'
import { makeCaller, registerTestFileForCleanup } from './caller.js'
import { createProofFixture, type ApiFixture } from './fixtures.js'

let fx: ApiFixture
let eic: { id: string; email: string }
const teardownSharedConnections = registerTestFileForCleanup()
const as = (id: string, role: string, email: string, tenantId = fx.tenantId) => makeCaller({ id, role, tenantId, email } as never)

beforeAll(async () => {
  fx = await createProofFixture('audit')
  eic = await prisma.user.create({ data: { tenantId: fx.tenantId, role: 'EDITOR_IN_CHIEF', keycloakId: `kc-audit-eic-${fx.tenantId}`, email: `eic-${fx.tenantId.slice(0, 8)}@test.local` } })
})
afterAll(async () => { await fx.cleanup(); await teardownSharedConnections() })

const eventsFor = (submissionId: string) =>
  prisma.auditEvent.findMany({ where: { submissionId }, orderBy: { createdAt: 'asc' } })

describe('recording', () => {
  it('records a person’s change with who, which role, what and on which article — never free text', async () => {
    const ed = await prisma.user.findUniqueOrThrow({ where: { id: fx.editorId } })
    await as(ed.id, 'SECTION_EDITOR', ed.email).submission.advanceStatus({ submissionId: fx.submissionId, toStatus: 'TYPESETTING', note: 'private note text' })
    const [e] = (await eventsFor(fx.submissionId)).filter(x => x.action === 'submission.advanceStatus')
    expect(e).toMatchObject({
      tenantId: fx.tenantId, actorType: 'USER', actorId: ed.id, actorEmail: ed.email, actorRole: 'SECTION_EDITOR',
      ok: true, error: null, ids: { submissionId: fx.submissionId }, details: { toStatus: 'TYPESETTING' },
    })
    expect(JSON.stringify(e)).not.toContain('private note text')
  })

  it('records refused attempts too', async () => {
    const ce = await prisma.user.findUniqueOrThrow({ where: { id: fx.copyEditorId } })
    await expect(as(ce.id, 'COPY_EDITOR', ce.email).submission.makeDecision({ submissionId: fx.submissionId, decision: 'ACCEPT' } as never)).rejects.toThrow()
    const e = (await eventsFor(fx.submissionId)).find(x => x.action === 'submission.makeDecision')!
    expect(e.ok).toBe(false)
    expect(e.error).toMatch(/^FORBIDDEN: /)
    expect(e.actorId).toBe(ce.id)
  })

  it('records what a change created, and places ids from another organisation nowhere', async () => {
    const saved = await as(eic.id, 'EDITOR_IN_CHIEF', eic.email).emailTemplate.save({ publicationId: fx.publicationId, key: 'PUBLISHED', subject: 'Out', body: 'Body' })
    const e = await prisma.auditEvent.findFirstOrThrow({ where: { tenantId: fx.tenantId, action: 'emailTemplate.save' } })
    expect(e.ids).toEqual({ publicationId: fx.publicationId, resultId: saved.id })
    // An outsider pointing at our article: refused, recorded in their own organisation, not on our article.
    const out = await prisma.user.findUniqueOrThrow({ where: { id: fx.outsiderEditorId } })
    await expect(as(out.id, 'SECTION_EDITOR', out.email, fx.outsiderTenantId).submission.advanceStatus({ submissionId: fx.submissionId, toStatus: 'PROOF_REVIEW' })).rejects.toThrow()
    const theirs = await prisma.auditEvent.findFirstOrThrow({ where: { actorId: out.id } })
    expect(theirs).toMatchObject({ tenantId: fx.outsiderTenantId, submissionId: null, ok: false })
  })

  it('records saves from the document editor and provider callbacks', async () => {
    await auditEvent({ submissionId: fx.submissionId, action: 'manuscript.editedInOnlyOffice', userId: fx.copyEditorId, tool: 'onlyoffice', ids: { manuscriptId: 'm1' } })
    await auditEvent({ submissionId: fx.submissionId, action: 'manuscript.editedInOnlyOffice', userId: 'not-a-user', tool: 'onlyoffice' })
    const saves = (await eventsFor(fx.submissionId)).filter(x => x.action === 'manuscript.editedInOnlyOffice')
    expect(saves.map(s => [s.actorType, s.actorRole, s.tool])).toEqual([['USER', 'COPY_EDITOR', null], ['TOOL', null, 'onlyoffice']])
  })
})

describe('reading', () => {
  it('is for organisation admins and the editor-in-chief', async () => {
    const ed = await prisma.user.findUniqueOrThrow({ where: { id: fx.editorId } })
    await expect(as(ed.id, 'SECTION_EDITOR', ed.email).audit.list({})).rejects.toThrow(/organisation admins/)
  })

  it('shows the organisation’s events, newest first, with filters and paging', async () => {
    await prisma.auditEvent.create({ data: { tenantId: fx.tenantId, submissionId: fx.submissionId, actorType: 'TOOL', tool: 'latex/LATEX', toolVersion: 'abc123', action: 'job', ids: { outputId: 'o1' } } })
    const c = as(eic.id, 'EDITOR_IN_CHIEF', eic.email)
    const all = await c.audit.list({ submissionId: fx.submissionId })
    expect(all.events[0]).toMatchObject({ actorType: 'TOOL', tool: 'latex/LATEX', toolVersion: 'abc123' })
    expect(all.events.every(e => e.submissionTitle?.startsWith('Proof test submission'))).toBe(true)
    expect((await c.audit.list({ submissionId: fx.submissionId, actorType: 'USER' })).events.every(e => e.actorType === 'USER')).toBe(true)
    expect((await c.audit.list({ failedOnly: true })).events.map(e => e.action)).toEqual(['submission.makeDecision'])
    expect((await c.audit.list({ search: 'LATEX' })).events).toHaveLength(1)
    const p1 = await c.audit.list({ limit: 2 })
    const p2 = await c.audit.list({ limit: 2, cursor: p1.nextCursor! })
    expect(p1.events).toHaveLength(2)
    expect(p2.events[0]!.id).not.toBe(p1.events[1]!.id)
    // Nothing from the other organisation.
    expect((await c.audit.list({ limit: 200 })).events.some(e => e.actorId === fx.outsiderEditorId)).toBe(false)
  })

  it('leaves out the viewer’s own papers', async () => {
    const c = as(eic.id, 'EDITOR_IN_CHIEF', eic.email)
    await prisma.submission.update({ where: { id: fx.submissionId }, data: { coAuthors: [{ name: 'Chief', email: eic.email.toUpperCase() }] } })
    expect((await c.audit.list({ submissionId: fx.submissionId })).events).toEqual([])
    expect((await c.audit.exportCsv({ submissionId: fx.submissionId })).rows).toBe(0)
    await prisma.submission.update({ where: { id: fx.submissionId }, data: { coAuthors: [] } })
    expect((await c.audit.list({ submissionId: fx.submissionId })).events.length).toBeGreaterThan(0)
  })

  it('exports CSV safe to open in a spreadsheet, and records the export', async () => {
    await prisma.auditEvent.create({ data: { tenantId: fx.tenantId, actorType: 'USER', actorEmail: '=HYPERLINK("x")', action: 'test.formula' } })
    const c = as(eic.id, 'EDITOR_IN_CHIEF', eic.email)
    const exports = () => prisma.auditEvent.count({ where: { tenantId: fx.tenantId, action: 'audit.exportCsv', actorId: eic.id } })
    const before = await exports()
    const r = await c.audit.exportCsv({})
    const lines = r.csv.trim().split('\r\n')
    expect(lines[0]).toBe('time,actor_type,person,role,tool,tool_version,action,ok,error,submission_id,ids,details')
    expect(lines.length).toBe(r.rows + 1)
    expect(r.csv).toContain(`"'=HYPERLINK(""x"")"`)
    expect(await exports()).toBe(before + 1)
  })
})
