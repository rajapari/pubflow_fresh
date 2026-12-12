// X2: a third-party tool registered as data (manifest + address) runs on an
// article with no change to PubFlow's code, receives a signed request, and
// its answer is recorded only if it keeps to the contract.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { createServer, type Server } from 'node:http'
import { createHmac, randomUUID } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import type { Job } from 'bullmq'
import { prisma } from '../src/lib/prisma.js'
import { toolProcessor } from '../src/processors/tool.js'
import { toContract } from '../src/processors/copyedit.js'
import { createFixture, type Fixture } from './helpers.js'

let fx: Fixture
let server: Server
let url: string
// What the dummy tool answers next, and what it last received.
let answer: { status: number; body: unknown } = { status: 200, body: {} }
let received: { headers: Record<string, string | string[] | undefined>; body: string } | null = null

const SECRET = 'a'.repeat(64)
const manifest = (key: string) => ({
  key, name: 'Dummy reference checker', version: '0.3.1', stage: 'SUBMITTED',
  inputs: ['metadata'], outputs: ['suggestions', 'report'], vendor: 'Dummy Ltd',
  costPerRun: { amount: 0.1, currency: 'USD', basis: 'run' },
})

beforeAll(async () => {
  fx = await createFixture('tools')
  server = createServer((req, res) => {
    let body = ''
    req.on('data', c => { body += c })
    req.on('end', () => {
      received = { headers: req.headers, body }
      res.writeHead(answer.status, { 'content-type': 'application/json' })
      res.end(typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body))
    })
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/check`
})
afterAll(async () => { await new Promise(r => server.close(r)); await fx.cleanup() })

async function register(opts: { tenantId?: string; active?: boolean; manifest?: unknown } = {}) {
  const key = `dummy-${randomUUID().slice(0, 8)}`
  return prisma.toolRegistration.create({
    data: { tenantId: opts.tenantId ?? fx.tenantId, key, manifest: (opts.manifest ?? manifest(key)) as object, endpointUrl: url, secret: SECRET, active: opts.active ?? true },
  })
}
const run = (registrationId: string) => toolProcessor({ data: { type: 'TOOL_RUN', submissionId: fx.submissionId, registrationId } } as Job) as Promise<Record<string, unknown>>
const lastRun = (key: string) => prisma.toolRun.findFirstOrThrow({ where: { submissionId: fx.submissionId, toolKey: key }, orderBy: { createdAt: 'desc' } })

describe('a third-party tool', () => {
  it('gets a signed request with what its manifest asks for, and its suggestions are recorded', async () => {
    const reg = await register()
    answer = { status: 200, body: {
      suggestions: [{ location: 'Reference 4', original: 'doi:10.1/x', suggestion: 'doi:10.1/y', rule: 'doi-mismatch', severity: 'required' }],
      report: { checked: 12 }, confidence: 0.7,
    } }
    const r = await run(reg.id)
    expect(r).toMatchObject({ status: 'done', suggestions: 1, confidence: 0.7 })

    const body = JSON.parse(received!.body)
    expect(body.tool).toEqual({ key: reg.key, version: '0.3.1' })
    expect(body.submission).toMatchObject({ id: fx.submissionId })
    expect(body.manuscript).toBeUndefined() // not asked for
    const ts = String(received!.headers['x-pubflow-timestamp'])
    expect(received!.headers['x-pubflow-signature']).toBe(`v1=${createHmac('sha256', SECRET).update(`${ts}.${received!.body}`).digest('hex')}`)

    const row = await lastRun(reg.key)
    expect(row).toMatchObject({ status: 'DONE', external: true, vendor: 'Dummy Ltd', toolVersion: '0.3.1', confidence: 0.7, report: { checked: 12 } })
    expect(body.runId).toBe(row.id)
  })

  it('cannot hand back an edited file: an answer outside the contract is refused', async () => {
    const reg = await register()
    answer = { status: 200, body: { suggestions: [], report: {}, confidence: 0.9, editedDocument: 'UEsDB…' } }
    expect(await run(reg.id)).toMatchObject({ status: 'failed' })
    const row = await lastRun(reg.key)
    expect(row.status).toBe('FAILED')
    expect(row.error).toMatch(/Answer refused: result: unexpected editedDocument \(tools suggest; they never return edited files\)/)
    expect(row.suggestions).toEqual([])

    answer = { status: 200, body: { suggestions: [{ suggestion: 'x', location: 'y', apply: true }], report: {}, confidence: 2 } }
    await run(reg.id)
    expect((await lastRun(reg.key)).error).toMatch(/Answer refused/)
  })

  it('records errors from the tool and does not throw', async () => {
    const reg = await register()
    answer = { status: 500, body: 'boom' }
    expect(await run(reg.id)).toMatchObject({ status: 'failed', error: expect.stringMatching(/HTTP 500: boom/) })
    answer = { status: 200, body: 'not json' }
    expect(await run(reg.id)).toMatchObject({ status: 'failed', error: 'Tool answer is not JSON' })
  })

  it('does not run when paused, invalid, or belonging to another organisation', async () => {
    received = null
    expect(await run((await register({ active: false })).id)).toMatchObject({ status: 'skipped' })
    expect(await run((await register({ manifest: { key: 'x' } })).id)).toMatchObject({ status: 'skipped' })
    expect(await run((await register({ tenantId: fx.outsiderTenantId })).id)).toMatchObject({ status: 'skipped', reason: expect.stringMatching(/another organisation/) })
    expect(received).toBeNull()
  })
})

describe('the Style-Manual Engine in the contract’s shape', () => {
  it('turns every finding into a suggestion, never an edit, with confidence from what ran', () => {
    const r = toContract({
      languageTool: { matches: [
        { message: 'Possible typo', replacements: ['their'], ruleId: 'MORFOLOGIK', issueType: 'misspelling', context: 'over thier heads', contextOffset: 5, contextLength: 5 },
        { message: 'Use an en dash', replacements: [], ruleId: 'DASH', issueType: 'typographical', context: 'pages 4-5' },
      ] },
      ai: { edits: [{ location: '§2', original: 'utilize', suggestion: 'use', rule: 'Plain words', severity: 'required' }] },
    })
    expect(r.confidence).toBe(0.8)
    expect(r.suggestions).toEqual([
      { location: '§2', original: 'utilize', suggestion: 'use', rule: 'Plain words', severity: 'required' },
      { location: 'over thier heads', original: 'thier', suggestion: 'their (Possible typo)', rule: 'MORFOLOGIK', severity: 'recommended' },
      { location: 'pages 4-5', suggestion: 'Use an en dash', rule: 'DASH', severity: 'info' },
    ])
    expect(toContract({ languageTool: { matches: [] }, ai: { skipped: true } }).confidence).toBe(0.6)
    expect(toContract({ languageTool: { error: 'down' }, ai: { skipped: true } }).confidence).toBe(0.4)
  })
})
