// X3: every outside service runs live, on its provider's test system, or on
// a local mock, chosen by configuration; every call is recorded on what it
// concerns; and the mocks refuse what the real service would refuse.
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest'
import {
  adapterMode, runIntegration, missingCredentials, stripeKeyProblem, INTEGRATION_KEYS, INTEGRATION_SERVICES,
  crossrefMock, printMock, pmcMock, archiveMock, doajMock, emailMock, paymentsMock, razorpayMock, orcidMock,
  esignMock, onixMock, forensicsMock, similarityMock, isValidOrcid, ORCID_MOCK_ID,
} from '@pubflow/types'
import { prisma } from '../src/lib/prisma.js'
import { crossrefDeposit } from '../src/lib/crossref.js'
import { printJob } from '../src/lib/printod.js'
import { pmcDeposit } from '../src/lib/pubmed.js'
import { makeCaller, registerTestFileForCleanup } from './caller.js'
import { createProofFixture, type ApiFixture } from './fixtures.js'

let fx: ApiFixture
let issueId: string
let eic: { id: string; email: string }
const teardownSharedConnections = registerTestFileForCleanup()
const as = (id: string, role: string, email: string, tenantId = fx.tenantId) => makeCaller({ id, role, tenantId, email } as never)

beforeAll(async () => {
  fx = await createProofFixture('integr')
  issueId = (await prisma.issue.create({ data: { publicationId: fx.publicationId, year: 2026, volume: 1, number: 1 } })).id
  await prisma.submission.update({ where: { id: fx.submissionId }, data: { issueId } })
  eic = await prisma.user.create({ data: { tenantId: fx.tenantId, role: 'EDITOR_IN_CHIEF', keycloakId: `kc-integr-eic-${fx.tenantId}`, email: `eic-integr-${fx.tenantId.slice(0, 8)}@test.local` } })
})
afterAll(async () => { await fx.cleanup(); await teardownSharedConnections() })
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals() })

describe('choosing the mode', () => {
  const dev = { NODE_ENV: 'development' }
  const prod = { NODE_ENV: 'production' }

  it('is safe by default: test system with keys, mock without (off on a live site)', () => {
    expect(adapterMode('crossref', { configured: true }, dev)).toBe('sandbox')
    expect(adapterMode('crossref', { configured: false }, dev)).toBe('mock')
    expect(adapterMode('crossref', { configured: false }, prod)).toBe('off')
    expect(adapterMode('crossref', { configured: true }, prod)).toBe('sandbox') // never live by accident
    // No test system at PMC: keys mean the real thing.
    expect(adapterMode('pmc', { configured: true }, prod)).toBe('live')
    // Only a mock exists for DOAJ yet: keys alone never reach a real archive.
    expect(adapterMode('doaj', { configured: true }, dev)).toBe('mock')
    expect(adapterMode('doaj', { configured: true }, prod)).toBe('off')
  })

  it('reads credentials from the environment when the caller does not say', () => {
    expect(adapterMode('print', {}, { ...dev, LULU_CLIENT_KEY: 'k', LULU_CLIENT_SECRET: 's' })).toBe('mock')
    expect(adapterMode('print', {}, { ...dev, LULU_CLIENT_KEY: 'k', LULU_CLIENT_SECRET: 's', LULU_POD_PACKAGE_ID: 'p' })).toBe('sandbox')
    expect(missingCredentials('print', { LULU_CLIENT_KEY: 'k' })).toEqual(['LULU_CLIENT_SECRET', 'LULU_POD_PACKAGE_ID'])
    expect(missingCredentials('ai', { NODE_ENV: 'production', ANTHROPIC_API_KEY_DEV: 'x' })).toEqual(['ANTHROPIC_API_KEY_PROD'])
  })

  it('per organisation beats per service beats the default', () => {
    const env = { ...prod, ADAPTER_DEFAULT: 'mock', ADAPTER_CROSSREF: 'sandbox', ADAPTER_CROSSREF_ACME_PRESS: 'LIVE' }
    expect(adapterMode('crossref', { tenantSlug: 'acme-press', configured: true }, env)).toBe('live')
    expect(adapterMode('crossref', { tenantSlug: 'other', configured: true }, env)).toBe('sandbox')
    expect(adapterMode('print', { configured: true }, env)).toBe('mock')
    expect(adapterMode('print', { configured: true }, { ...env, ADAPTER_PRINT: 'off' })).toBe('off')
    expect(adapterMode('print', { configured: true }, { ...env, ADAPTER_PRINT: 'nonsense' })).toBe('mock')
    // A sandbox default falls back to the mock where there is no test system.
    expect(adapterMode('pmc', { configured: true }, { ADAPTER_DEFAULT: 'sandbox' })).toBe('mock')
  })

  it('keeps the settings that existed before adapters', () => {
    expect(adapterMode('crossref', { configured: true }, { ...prod, CROSSREF_TEST_MODE: 'false' })).toBe('live')
    expect(adapterMode('crossref', { configured: true }, { ...prod, CROSSREF_TEST_MODE: 'true' })).toBe('sandbox')
    expect(adapterMode('similarity', { configured: true }, { ...prod, COPYLEAKS_SANDBOX: 'false' })).toBe('live')
    expect(adapterMode('crossref', { configured: false }, { ...prod, CROSSREF_TEST_MODE: 'false' })).toBe('off')
  })

  it('every service in the roadmap has a mock, and a test system where the provider has one or a named item that builds it', () => {
    for (const k of INTEGRATION_KEYS) {
      const s = INTEGRATION_SERVICES[k] as { built: readonly string[]; hasSandbox: boolean; pending?: string }
      expect(s.built, k).toContain('mock')
      if (!s.built.includes('live')) expect(s.pending, k).toMatch(/^[A-Z]\d$/)
      if (s.hasSandbox && !s.built.includes('sandbox')) expect(s.pending, k).toBeTruthy()
    }
  })

  it('refuses a Stripe key from the wrong system', () => {
    expect(stripeKeyProblem('sk_test_abc', 'sandbox')).toBeNull()
    expect(stripeKeyProblem('sk_live_abc', 'sandbox')).toMatch(/not a test key/)
    expect(stripeKeyProblem('sk_test_abc', 'live')).toMatch(/not a live key/)
    expect(stripeKeyProblem(undefined, 'live')).toMatch(/missing/)
    expect(stripeKeyProblem(undefined, 'mock')).toBeNull()
  })
})

describe('recording calls', () => {
  const subject = () => ({ type: 'submission' as const, id: fx.submissionId })
  const env = { NODE_ENV: 'development' }
  const callsOf = (operation: string) => prisma.integrationCall.findMany({ where: { tenantId: fx.tenantId, operation }, orderBy: { createdAt: 'asc' } })

  it('records a success with the provider’s reference', async () => {
    const r = await runIntegration(prisma, { service: 'print', operation: 't-ok', tenantId: fx.tenantId, subject: subject(), env, ref: (x: { id: string }) => x.id }, {
      mock: async () => ({ id: 'job-1' }),
    })
    expect(r).toMatchObject({ ok: true, mode: 'mock', result: { id: 'job-1' } })
    const [c] = await callsOf('t-ok')
    expect(c).toMatchObject({ service: 'print', mode: 'mock', status: 'SUCCEEDED', attempts: 1, externalRef: 'job-1', submissionId: fx.submissionId })
    expect(c!.finishedAt).not.toBeNull()
  })

  it('retries, showing RETRYING meanwhile, then records the outcome', async () => {
    let n = 0
    const seen: string[] = []
    const r = await runIntegration(prisma, { service: 'crossref', operation: 't-retry', tenantId: fx.tenantId, subject: subject(), env, retries: 2, retryDelayMs: 1 }, {
      mock: async () => {
        n++
        if (n > 1) seen.push((await callsOf('t-retry'))[0]!.status)
        if (n < 3) throw new Error(`down ${n}`)
        return 'ok'
      },
    })
    expect(r.ok).toBe(true)
    expect(seen).toEqual(['RETRYING', 'RETRYING'])
    expect((await callsOf('t-retry'))[0]).toMatchObject({ status: 'SUCCEEDED', attempts: 3, error: null })

    const f = await runIntegration(prisma, { service: 'crossref', operation: 't-fail', tenantId: fx.tenantId, subject: subject(), env, retries: 1, retryDelayMs: 1 }, {
      mock: async () => { throw new Error('still down') },
    })
    expect(f).toMatchObject({ ok: false, error: 'still down' })
    expect((await callsOf('t-fail'))[0]).toMatchObject({ status: 'FAILED', attempts: 2, error: 'still down' })
  })

  it('fails loudly when the chosen mode has no implementation, and records nothing when off', async () => {
    const r = await runIntegration(prisma, { service: 'doaj', operation: 't-live', tenantId: fx.tenantId, subject: subject(), env: { ADAPTER_DOAJ: 'live' } }, { mock: async () => 1 })
    expect(r).toMatchObject({ ok: false, mode: 'live' })
    expect((await callsOf('t-live'))[0]).toMatchObject({ status: 'FAILED', error: expect.stringMatching(/no live implementation yet \(built with I3\)/) })

    const off = await runIntegration(prisma, { service: 'doaj', operation: 't-off', tenantId: fx.tenantId, subject: subject(), env: { NODE_ENV: 'production' } }, { mock: async () => 1 })
    expect(off).toMatchObject({ mode: 'off', skipped: true })
    expect(await callsOf('t-off')).toHaveLength(0)
  })

  it('a failure to record never stops the call', async () => {
    const broken = { integrationCall: { create: async () => { throw new Error('db down') }, update: async () => { throw new Error('db down') } } }
    const r = await runIntegration(broken, { service: 'print', operation: 'x', subject: subject(), env }, { mock: async () => 7 })
    expect(r).toMatchObject({ ok: true, result: 7, callId: null })
  })
})

describe('the services through their adapters', () => {
  const issue = (doi: string) => ({
    doiPrefix: '10.5555', journalTitle: 'J', year: 2026, articles: [{ doi, title: 'T', firstName: 'A', lastName: 'B', coAuthors: [], resourceUrl: 'https://x.test/a', pubDate: new Date() }],
  })
  const creds = { depositorName: 'J', depositorEmail: 'd@x.test' }

  it('Crossref: mock without a login, recorded on the issue; test system with one', async () => {
    vi.stubEnv('NODE_ENV', 'test')
    const fetchMock = vi.fn(async () => new Response('Your batch was successfully received'))
    vi.stubGlobal('fetch', fetchMock)
    const m = await crossrefDeposit(prisma, { tenantId: fx.tenantId, subject: { type: 'issue', id: issueId }, issue: issue('10.5555/a1'), creds })
    expect(m).toMatchObject({ ok: true, mode: 'mock' })
    expect(fetchMock).not.toHaveBeenCalled()

    const s = await crossrefDeposit(prisma, { tenantId: fx.tenantId, subject: { type: 'issue', id: issueId }, issue: issue('10.5555/a2'), creds: { ...creds, loginId: 'x', loginPassword: 'y' } })
    expect(s).toMatchObject({ ok: true, mode: 'sandbox' })
    expect(String(fetchMock.mock.calls[0]![0])).toContain('test.crossref.org')

    // A refusal from Crossref is a failure, retried, not a silent "maybe".
    fetchMock.mockImplementation(async () => new Response('Error: bad login'))
    vi.stubEnv('ADAPTER_CROSSREF', 'sandbox')
    const bad = await crossrefDeposit(prisma, { tenantId: fx.tenantId, subject: { type: 'issue', id: issueId }, issue: issue('10.5555/a3'), creds: { ...creds, loginId: 'x', loginPassword: 'y' } })
    expect(bad.ok).toBe(false)
  }, 20_000)

  it('Lulu: the sandbox address in test mode, and orders are never retried', async () => {
    const urls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      urls.push(String(url))
      if (String(url).includes('/token')) return new Response(JSON.stringify({ access_token: 't' }))
      return new Response('nope', { status: 500 })
    }))
    const base = { tenantId: fx.tenantId, subject: { type: 'submission' as const, id: fx.submissionId }, title: 'T', interiorUrl: 'https://x.test/i.pdf', contactEmail: 'c@x.test', externalId: fx.submissionId }
    const r = await printJob(prisma, { ...base, creds: { clientKey: 'k', clientSecret: 's', podPackageId: 'p' } })
    expect(r).toMatchObject({ ok: false, mode: 'sandbox' })
    expect(urls.every(u => u.startsWith('https://api.sandbox.lulu.com/'))).toBe(true)
    expect(urls.filter(u => u.includes('print-jobs'))).toHaveLength(1)

    const m = await printJob(prisma, { ...base, creds: {} })
    expect(m).toMatchObject({ ok: true, mode: 'mock' })
  })

  it('PubMed Central: the mock checks it is JATS', async () => {
    const ok = await pmcDeposit(prisma, { tenantId: fx.tenantId, submissionId: fx.submissionId, jatsXml: '<article><front/></article>', filename: 'a.xml', creds: {} })
    expect(ok).toMatchObject({ ok: true, mode: 'mock' })
    const bad = await pmcDeposit(prisma, { tenantId: fx.tenantId, submissionId: fx.submissionId, jatsXml: '<html/>', filename: 'b.xml', creds: {} })
    expect(bad).toMatchObject({ ok: false, error: expect.stringMatching(/not a JATS article/) })
  }, 30_000)
})

describe('publishing an issue with no keys runs the whole flow on mocks', () => {
  it('records the Crossref deposit on the issue, without any network call', async () => {
    vi.stubEnv('APP_URL', 'https://journals.example.org')
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const settings = { enableDoiRegistration: true, doiPrefix: '10.5555', crossrefLoginId: null, crossrefLoginPassword: null }
    await prisma.tenantSettings.upsert({ where: { tenantId: fx.tenantId }, create: { tenantId: fx.tenantId, ...settings }, update: settings })
    const issue = await prisma.issue.create({ data: { publicationId: fx.publicationId, year: 2026, volume: 2, number: 1 } })
    const sub = await prisma.submission.create({
      data: { tenantId: fx.tenantId, publicationId: fx.publicationId, authorId: fx.authorId, title: 'Mock-published paper', keywords: ['k'], status: 'APPROVED', submittedAt: new Date(), issueId: issue.id },
    })
    expect(await as(eic.id, 'EDITOR_IN_CHIEF', eic.email).issue.publish({ id: issue.id })).toEqual({ published: 1 })

    // The deposit runs in the background after publishing.
    let call = null
    for (let i = 0; i < 50 && !call; i++) {
      call = await prisma.integrationCall.findFirst({ where: { subjectType: 'issue', subjectId: issue.id, service: 'crossref', status: 'SUCCEEDED' } })
      if (!call) await new Promise(r => setTimeout(r, 100))
    }
    expect(call).toMatchObject({ mode: 'mock', operation: 'deposit', externalRef: expect.stringMatching(/^pubflow-/) })
    expect((call!.response as { dois: string[] }).dois).toEqual([`10.5555/2026.${sub.id.slice(0, 8)}`])
    expect(fetchMock).not.toHaveBeenCalled()
  }, 30_000)
})

describe('mocks refuse what the real service would', () => {
  it.each([
    ['crossref', () => crossrefMock.deposit('<doi_batch><doi_batch_id>b</doi_batch_id><doi>bad</doi></doi_batch>', 'b'), /malformed DOI/],
    ['similarity', () => similarityMock.scan(new Uint8Array(), 'x'), /empty manuscript/],
    ['print', () => printMock.createJob({ title: 'T', interiorUrl: 'https://x/i.pdf', quantity: 1, externalId: 'e', shippingAddress: { name: 'N', street1: 'S', city: 'C', country_code: 'usa', postcode: '1' } }), /shipping address/],
    ['pmc', () => pmcMock.deposit('<article/>', 'a.pdf'), /\.xml/],
    ['portico', () => archiveMock.deliver('portico', 'x', 'a'), /JATS/],
    ['doaj', () => doajMock.createArticle({ title: 'T', url: 'https://x' }), /ISSN or a DOI/],
    ['email', () => emailMock.send({ to: 'nobody', subject: 's', html: '' }), /recipient/],
    ['payments', () => paymentsMock.sendInvoice({ email: 'a@b.c', amountCents: 0, currency: 'usd', description: '', metadata: {} }), /positive/],
    ['razorpay', () => razorpayMock.createOrder({ amountPaise: 50, currency: 'INR', receipt: 'r' }), /₹1/],
    ['orcid', () => orcidMock.exchangeCode(' '), /code missing/],
    ['esign', () => esignMock.requestSignatures({ documentName: 'Contract', signers: [] }), /no signers/],
    ['onix', () => onixMock.deliver('r', '<ONIXMessage/>'), /no products/],
    ['forensics', () => forensicsMock.analyse(new Uint8Array()), /empty image/],
  ] as const)('%s', async (_name, call, msg) => {
    await expect(call()).rejects.toThrow(msg)
  })

  it('and give stable, clearly-marked answers to good requests', async () => {
    const a = await razorpayMock.createOrder({ amountPaise: 10000, currency: 'INR', receipt: 'r1' })
    const b = await razorpayMock.createOrder({ amountPaise: 10000, currency: 'INR', receipt: 'r1' })
    expect(a).toEqual(b)
    expect(a).toMatchObject({ mock: true, id: expect.stringMatching(/^order_mock_/) })
    expect(isValidOrcid((await orcidMock.exchangeCode('c')).orcid)).toBe(true)
    expect(ORCID_MOCK_ID).toBe('0000-0002-1825-0097')
    expect(await onixMock.deliver('r', '<ONIXMessage><Product/><Product/></ONIXMessage>')).toMatchObject({ products: 2, accepted: true })
    expect((await similarityMock.scan(new Uint8Array([1]), 'x')).score.aggregatedScore).toBe(12)
  })
})

describe('who sees what', () => {
  it('admins see each service’s mode and what is missing, never a credential value', async () => {
    vi.stubEnv('LULU_CLIENT_SECRET', 'super-secret-value')
    const list = await as(eic.id, 'EDITOR_IN_CHIEF', eic.email).integration.services()
    expect(list.map(s => s.key)).toEqual(INTEGRATION_KEYS)
    const print = list.find(s => s.key === 'print')!
    expect(print.missing).toContain('LULU_CLIENT_KEY')
    expect(print.last30.succeeded).toBeGreaterThan(0)
    expect(JSON.stringify(list)).not.toContain('super-secret-value')
    const ed = await prisma.user.findUniqueOrThrow({ where: { id: fx.editorId } })
    await expect(as(ed.id, 'SECTION_EDITOR', ed.email).integration.services()).rejects.toThrow(/admins/)
  })

  it('counts emails from the audit trail, since each one is not recorded as a call', async () => {
    const before = (await as(eic.id, 'EDITOR_IN_CHIEF', eic.email).integration.services()).find(s => s.key === 'email')!.last30
    await prisma.auditEvent.createMany({ data: [
      { tenantId: fx.tenantId, actorType: 'TOOL', tool: 'notification/NOTIFICATION', action: 'job', ok: true },
      { tenantId: fx.tenantId, actorType: 'TOOL', tool: 'notification/NOTIFICATION', action: 'job', ok: false, error: 'SMTP down' },
    ] })
    const after = (await as(eic.id, 'EDITOR_IN_CHIEF', eic.email).integration.services()).find(s => s.key === 'email')!.last30
    expect(after).toEqual({ succeeded: before.succeeded + 1, failed: before.failed + 1, pending: 0 })
    await prisma.auditEvent.deleteMany({ where: { tenantId: fx.tenantId, tool: 'notification/NOTIFICATION' } })
  })

  it('says when Copyleaks is set up but cannot send its results back here', async () => {
    for (const [k, v] of Object.entries({ COPYLEAKS_EMAIL: 'x@example.org', COPYLEAKS_API_KEY: 'k', COPYLEAKS_SANDBOX: 'true', ADAPTER_DEFAULT: '', ADAPTER_SIMILARITY: '' })) vi.stubEnv(k, v)
    const similarity = async () => (await as(eic.id, 'EDITOR_IN_CHIEF', eic.email).integration.services()).find(s => s.key === 'similarity')!
    vi.stubEnv('API_URL', 'http://localhost:3001')
    expect(await similarity()).toMatchObject({ mode: 'sandbox', missing: [], blocked: expect.stringMatching(/public web address.*localhost:3001/) })
    vi.stubEnv('API_URL', 'https://pubflow.example.org')
    expect((await similarity()).blocked).toBeNull()
    vi.stubEnv('ADAPTER_SIMILARITY', 'mock')
    vi.stubEnv('API_URL', 'http://localhost:3001')
    expect((await similarity()).blocked).toBeNull()
  })

  it('staff see an article’s calls with its issue’s; other organisations see nothing', async () => {
    const ed = await prisma.user.findUniqueOrThrow({ where: { id: fx.editorId } })
    const calls = await as(ed.id, 'SECTION_EDITOR', ed.email).integration.forSubject({ submissionId: fx.submissionId })
    expect(calls.some(c => c.service === 'crossref' && c.subjectType === 'issue')).toBe(true)
    expect(calls.some(c => c.service === 'pmc' && c.subjectType === 'submission')).toBe(true)
    const issueCalls = await as(ed.id, 'SECTION_EDITOR', ed.email).integration.forSubject({ issueId })
    expect(issueCalls.every(c => c.subjectType === 'issue')).toBe(true)

    const out = await prisma.user.findUniqueOrThrow({ where: { id: fx.outsiderEditorId } })
    await expect(as(out.id, 'SECTION_EDITOR', out.email, fx.outsiderTenantId).integration.forSubject({ submissionId: fx.submissionId })).rejects.toThrow()
    const au = await prisma.user.findUniqueOrThrow({ where: { id: fx.authorId } })
    await expect(as(au.id, 'AUTHOR', au.email).integration.forSubject({ submissionId: fx.submissionId })).rejects.toThrow()
  })
})
