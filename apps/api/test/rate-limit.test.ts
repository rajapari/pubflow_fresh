// OBS-48: the request limit can't be dodged with a made-up X-Forwarded-For or a
// made-up token, and a signed-in user is limited wherever they connect from.
import { describe, it, expect } from 'vitest'
import Fastify from 'fastify'
import rateLimit from '@fastify/rate-limit'
import { rateLimitKey, trustProxySetting } from '../src/lib/rate-limit.js'

// Stands in for the auth plugin's signature check.
const verify = async (req: { headers: { authorization?: string } }) => {
  const token = req.headers.authorization?.replace(/^Bearer\s+/i, '')
  if (token?.startsWith('good-')) return { sub: token.slice(5) }
  throw new Error('bad signature')
}

async function app() {
  const a = Fastify({ trustProxy: trustProxySetting({}) })
  await a.register(rateLimit, { max: 2, timeWindow: '1 minute', keyGenerator: req => rateLimitKey(req, verify as never) })
  a.get('/x', async () => ({ ok: true }))
  return a
}

describe('OBS-48: request limits', () => {
  it('trusts only private-network proxies unless told otherwise', () => {
    expect(trustProxySetting({})).toBe('loopback,linklocal,uniquelocal')
    expect(trustProxySetting({ TRUST_PROXY: '2' })).toBe(2)
    expect(trustProxySetting({ TRUST_PROXY: '10.0.0.0/8' })).toBe('10.0.0.0/8')
  })

  it('a made-up X-Forwarded-For from the internet buys no fresh allowance', async () => {
    const a = await app()
    const codes: number[] = []
    for (let i = 0; i < 3; i++) {
      const r = await a.inject({ method: 'GET', url: '/x', remoteAddress: '203.0.113.5', headers: { 'x-forwarded-for': `198.51.100.${i}` } })
      codes.push(r.statusCode)
    }
    expect(codes).toEqual([200, 200, 429])
    // OBS-50: the refusal says how long to wait.
    const refused = await a.inject({ method: 'GET', url: '/x', remoteAddress: '203.0.113.5' })
    expect(refused.statusCode).toBe(429)
    expect(Number(refused.headers['retry-after'])).toBeGreaterThan(0)
    await a.close()
  })

  it('behind the private proxy, each real client gets its own allowance', async () => {
    const a = await app()
    const from = (ip: string) => a.inject({ method: 'GET', url: '/x', remoteAddress: '10.0.0.7', headers: { 'x-forwarded-for': ip } })
    expect((await from('203.0.113.1')).statusCode).toBe(200)
    expect((await from('203.0.113.1')).statusCode).toBe(200)
    expect((await from('203.0.113.1')).statusCode).toBe(429)
    expect((await from('203.0.113.2')).statusCode).toBe(200)
    await a.close()
  })

  it('a signed-in user is limited wherever they connect from; made-up tokens count by address', async () => {
    const a = await app()
    const call = (ip: string, token: string) =>
      a.inject({ method: 'GET', url: '/x', remoteAddress: ip, headers: { authorization: `Bearer ${token}` } })
    expect((await call('203.0.113.10', 'good-cora')).statusCode).toBe(200)
    expect((await call('203.0.113.11', 'good-cora')).statusCode).toBe(200)
    expect((await call('203.0.113.12', 'good-cora')).statusCode).toBe(429)
    expect((await call('203.0.113.12', 'good-pria')).statusCode).toBe(200)
    expect((await call('203.0.113.20', 'forged-1')).statusCode).toBe(200)
    expect((await call('203.0.113.20', 'forged-2')).statusCode).toBe(200)
    expect((await call('203.0.113.20', 'forged-3')).statusCode).toBe(429)
    await a.close()
  })
})
