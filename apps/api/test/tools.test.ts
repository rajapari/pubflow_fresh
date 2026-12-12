// X2: every tool has a manifest and answers in one contract; tools are
// switched on or off per organisation, publisher or journal (most specific
// wins); third-party tools are registered as data and dispatched at their
// stage with no change to PubFlow's code.
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { BUILTIN_TOOLS, ToolManifestSchema, toolResultProblem } from '@pubflow/types'
import { prisma } from '../src/lib/prisma.js'
import { dispatchStageBots } from '../src/lib/bot-dispatch.js'
import { toolSwitches } from '../src/lib/tools.js'
import { makeCaller, registerTestFileForCleanup } from './caller.js'
import { createProofFixture, type ApiFixture } from './fixtures.js'

let fx: ApiFixture
let eic: { id: string; email: string }
let publisherId: string
const teardownSharedConnections = registerTestFileForCleanup()
const as = (id: string, role: string, email: string, tenantId = fx.tenantId) => makeCaller({ id, role, tenantId, email } as never)
const chief = () => as(eic.id, 'EDITOR_IN_CHIEF', eic.email)

beforeAll(async () => {
  fx = await createProofFixture('tools')
  eic = await prisma.user.create({ data: { tenantId: fx.tenantId, role: 'EDITOR_IN_CHIEF', keycloakId: `kc-tools-eic-${fx.tenantId}`, email: `eic-tools-${fx.tenantId.slice(0, 8)}@test.local` } })
  publisherId = (await prisma.publisher.create({ data: { tenantId: fx.tenantId, name: 'Tools Press' } })).id
  await prisma.publication.update({ where: { id: fx.publicationId }, data: { publisherId } })
})
afterAll(async () => { await fx.cleanup(); await teardownSharedConnections() })
afterEach(() => vi.unstubAllEnvs())

const validManifest = (key: string, stage = 'SUBMITTED') => ({
  key, name: 'Acme checker', version: '1.2.0', stage, inputs: ['metadata'], vendor: 'Acme Ltd',
})

describe('the contract', () => {
  it('accepts suggestions, a report and a confidence, and nothing else', () => {
    expect(toolResultProblem({ suggestions: [{ location: 'p1', suggestion: 'x' }], report: {}, confidence: 0.5 })).toBeNull()
    expect(toolResultProblem({ suggestions: [], report: {}, confidence: 0.5, document: 'edited' })).toMatch(/unexpected document .*never return edited files/)
    expect(toolResultProblem({ suggestions: [{ location: 'p1', suggestion: 'x', autoApply: true }], report: {}, confidence: 0.5 })).toMatch(/autoApply/)
    expect(toolResultProblem({ suggestions: [], report: {}, confidence: 1.5 })).toMatch(/confidence/)
    expect(toolResultProblem({ suggestions: [], confidence: 1 })).toMatch(/report/)
  })

  it('every one of PubFlow’s own tools has a valid manifest and a unique key', () => {
    const keys = BUILTIN_TOOLS.map(t => t.key)
    expect(new Set(keys).size).toBe(keys.length)
    for (const t of BUILTIN_TOOLS) expect(ToolManifestSchema.safeParse(t).success, t.key).toBe(true)
    expect(BUILTIN_TOOLS.find(t => t.key === 'style-manual')).toMatchObject({ stage: 'COPY_EDITING', usesAi: true, languages: ['en'] })
  })

  it('every bot that stage dispatch starts has a manifest, and every manifest is dispatched behind its switch', () => {
    const src = readFileSync(new URL('../src/lib/bot-dispatch.ts', import.meta.url), 'utf8')
    const gated = new Set([...src.matchAll(/on\('([a-z-]+)'\)/g)].map(m => m[1]))
    expect([...gated].sort()).toEqual(BUILTIN_TOOLS.map(t => t.key).sort())
  })
})

describe('switching tools on and off', () => {
  it('is on by default; the most specific setting wins; reset falls back', async () => {
    const on = async () => toolSwitches(prisma, fx.tenantId, fx.publicationId)
    expect((await on())('screening')).toBe(true)

    await chief().tool.setEnabled({ key: 'screening', enabled: false })
    expect((await on())('screening')).toBe(false)
    await chief().tool.setEnabled({ publisherId, key: 'screening', enabled: true })
    expect((await on())('screening')).toBe(true)
    await chief().tool.setEnabled({ publicationId: fx.publicationId, key: 'screening', enabled: false })
    expect((await on())('screening')).toBe(false)

    const list = await chief().tool.list({ publicationId: fx.publicationId })
    expect(list.find(t => t.manifest.key === 'screening')).toMatchObject({ enabled: false, setAt: 'journal', external: false })
    expect(list.find(t => t.manifest.key === 'similarity')).toMatchObject({ enabled: true, setAt: null })

    await chief().tool.reset({ publicationId: fx.publicationId, key: 'screening' })
    expect((await on())('screening')).toBe(true) // the publisher's setting again
    // Saving twice keeps one row per scope.
    await chief().tool.setEnabled({ publisherId, key: 'screening', enabled: true })
    expect(await prisma.toolSetting.count({ where: { tenantId: fx.tenantId, toolKey: 'screening', publisherId } })).toBe(1)
    // Another organisation's settings never apply.
    expect((await toolSwitches(prisma, fx.outsiderTenantId, null))('screening')).toBe(true)
  })

  it('refuses unknown tools, other organisations’ journals, and people outside production setup', async () => {
    await expect(chief().tool.setEnabled({ key: 'no-such-tool', enabled: false })).rejects.toThrow(/No such tool/)
    const out = await prisma.user.findUniqueOrThrow({ where: { id: fx.outsiderEditorId } })
    await expect(as(out.id, 'EDITOR_IN_CHIEF', out.email, fx.outsiderTenantId).tool.setEnabled({ publicationId: fx.publicationId, key: 'screening', enabled: false })).rejects.toThrow()
    const ce = await prisma.user.findUniqueOrThrow({ where: { id: fx.copyEditorId } })
    await expect(as(ce.id, 'COPY_EDITOR', ce.email).tool.setEnabled({ key: 'screening', enabled: false })).rejects.toThrow(/FORBIDDEN|production setup/)
  })
})

describe('registering a third-party tool', () => {
  it('needs only a manifest and an address; the secret is shown once', async () => {
    const r = await chief().tool.register({ manifest: validManifest('acme-checker'), endpointUrl: 'https://tools.example.com/pubflow' })
    expect(r.secret).toMatch(/^[0-9a-f]{64}$/)
    const regs = await chief().tool.registrations()
    expect(regs).toEqual([expect.objectContaining({ key: 'acme-checker', active: true, manifest: expect.objectContaining({ version: '1.2.0', vendor: 'Acme Ltd' }) })])
    expect(JSON.stringify(regs)).not.toContain(r.secret)
    expect((await chief().tool.list({})).find(t => t.manifest.key === 'acme-checker')).toMatchObject({ external: true, enabled: true })

    const rotated = await chief().tool.rotateSecret({ id: r.id })
    expect(rotated.secret).not.toBe(r.secret)
    await expect(chief().tool.register({ manifest: validManifest('acme-checker'), endpointUrl: 'https://tools.example.com/x' })).rejects.toThrow(/already registered/)
    await expect(chief().tool.update({ id: r.id, manifest: validManifest('renamed') })).rejects.toThrow(/keeps its key/)
  })

  it('refuses bad manifests, PubFlow’s own keys and unsafe addresses', async () => {
    await expect(chief().tool.register({ manifest: { ...validManifest('x1'), version: 'one' }, endpointUrl: 'https://t.example.com' })).rejects.toThrow(/version/)
    await expect(chief().tool.register({ manifest: { ...validManifest('x2'), stage: 'SOMEDAY' }, endpointUrl: 'https://t.example.com' })).rejects.toThrow(/stage/)
    await expect(chief().tool.register({ manifest: validManifest('style-manual'), endpointUrl: 'https://t.example.com' })).rejects.toThrow(/PubFlow's own/)
    await expect(chief().tool.register({ manifest: { ...validManifest('x3'), vendor: 'PubFlow' }, endpointUrl: 'https://t.example.com' })).rejects.toThrow(/own vendor/)
    await expect(chief().tool.register({ manifest: validManifest('x4'), endpointUrl: 'ftp://t.example.com' })).rejects.toThrow(/http/)
    vi.stubEnv('NODE_ENV', 'production')
    for (const u of ['http://t.example.com', 'https://10.0.0.5/x', 'https://localhost/x', 'https://minio/x', 'https://db.internal/x', 'https://u:p@t.example.com'])
      await expect(chief().tool.register({ manifest: validManifest('x5'), endpointUrl: u }), u).rejects.toThrow()
  })

  it('is for organisation admins and the editor-in-chief only', async () => {
    const pe = await prisma.user.create({ data: { tenantId: fx.tenantId, role: 'PRODUCTION_EDITOR', keycloakId: `kc-tools-pe-${fx.tenantId}`, email: `pe-tools-${fx.tenantId.slice(0, 8)}@test.local` } })
    await expect(as(pe.id, 'PRODUCTION_EDITOR', pe.email).tool.register({ manifest: validManifest('x6'), endpointUrl: 'https://t.example.com' })).rejects.toThrow(/admins/)
    // A production editor can still switch tools on and off.
    await as(pe.id, 'PRODUCTION_EDITOR', pe.email).tool.setEnabled({ publicationId: fx.publicationId, key: 'promo-kit', enabled: true })
  })
})

describe('dispatch honours the switches', () => {
  const recorder = () => {
    const added: Array<{ queue: string; name: string; data: Record<string, unknown> }> = []
    const queues = new Proxy({}, { get: (_t, queue: string) => ({ add: async (name: string, data: Record<string, unknown>) => { added.push({ queue, name, data }) } }) })
    return { added, queues: queues as never }
  }

  it('skips switched-off bots and runs third-party tools registered for the stage', async () => {
    const tool = await chief().tool.register({ manifest: validManifest('dispatch-checker', 'ACCEPTED'), endpointUrl: 'https://tools.example.com/d' })
    await chief().tool.register({ manifest: validManifest('later-checker', 'PUBLISHED'), endpointUrl: 'https://tools.example.com/l' })

    let r = recorder()
    await dispatchStageBots(prisma, r.queues, fx.submissionId, 'ACCEPTED')
    expect(r.added.map(a => a.name).sort()).toEqual(['apc-invoice', 'tool-run'])
    expect(r.added.find(a => a.name === 'tool-run')).toMatchObject({ queue: 'tool', data: { type: 'TOOL_RUN', submissionId: fx.submissionId, registrationId: tool.id } })

    await chief().tool.setEnabled({ publicationId: fx.publicationId, key: 'apc-invoice', enabled: false })
    await chief().tool.setEnabled({ publisherId, key: 'dispatch-checker', enabled: false })
    r = recorder()
    await dispatchStageBots(prisma, r.queues, fx.submissionId, 'ACCEPTED')
    expect(r.added).toEqual([])

    // A paused tool doesn't run even where it is switched on.
    await chief().tool.reset({ publisherId, key: 'dispatch-checker' })
    await chief().tool.update({ id: tool.id, active: false })
    r = recorder()
    await dispatchStageBots(prisma, r.queues, fx.submissionId, 'ACCEPTED')
    expect(r.added).toEqual([])
  })
})

describe('results', () => {
  it('staff see an article’s runs; authors and other organisations do not', async () => {
    await prisma.toolRun.create({ data: { tenantId: fx.tenantId, submissionId: fx.submissionId, toolKey: 'acme-checker', toolName: 'Acme checker', toolVersion: '1.2.0', vendor: 'Acme Ltd', external: true, status: 'DONE', confidence: 0.7, suggestions: [{ location: 'p1', suggestion: 'x', severity: 'info' }] } })
    const ed = await prisma.user.findUniqueOrThrow({ where: { id: fx.editorId } })
    const runs = await as(ed.id, 'SECTION_EDITOR', ed.email).tool.runs({ submissionId: fx.submissionId })
    expect(runs[0]).toMatchObject({ toolKey: 'acme-checker', status: 'DONE', confidence: 0.7 })
    const au = await prisma.user.findUniqueOrThrow({ where: { id: fx.authorId } })
    await expect(as(au.id, 'AUTHOR', au.email).tool.runs({ submissionId: fx.submissionId })).rejects.toThrow()
    const out = await prisma.user.findUniqueOrThrow({ where: { id: fx.outsiderEditorId } })
    await expect(as(out.id, 'SECTION_EDITOR', out.email, fx.outsiderTenantId).tool.runs({ submissionId: fx.submissionId })).rejects.toThrow()
  })

  it('removing a tool keeps its past results', async () => {
    const reg = await prisma.toolRegistration.findFirstOrThrow({ where: { tenantId: fx.tenantId, key: 'acme-checker' } })
    await chief().tool.remove({ id: reg.id })
    expect(await prisma.toolRegistration.count({ where: { id: reg.id } })).toBe(0)
    expect(await prisma.toolRun.count({ where: { submissionId: fx.submissionId, toolKey: 'acme-checker' } })).toBe(1)
  })
})
