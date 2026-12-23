// Request limits for the API (OBS-48).
//
// The limit existed (200 a minute) but was keyed by client address, and every
// proxy hop was trusted. A caller could send any X-Forwarded-For header and get
// a fresh allowance on every request, and everyone behind one office network
// shared one allowance. Now:
//   - a signed-in request counts against its user, whatever address it comes from;
//   - anything else counts against its address, and only private-network proxies
//     (the web app's /api/trpc proxy, the ingress) may say what that address is.
import type { FastifyRequest } from 'fastify'

/** Which proxy hops may set the client address. Override with TRUST_PROXY
 *  (a list of addresses, CIDR ranges or proxy-addr names, comma-separated, or
 *  a hop count) when a public load balancer sits in front. */
export function trustProxySetting(env: NodeJS.ProcessEnv = process.env): string | number {
  const v = env.TRUST_PROXY?.trim()
  if (!v) return 'loopback,linklocal,uniquelocal'
  return /^\d+$/.test(v) ? Number(v) : v
}

export const RATE_LIMIT_MAX = Number(process.env.RATE_LIMIT_MAX) || 200

type Verifier = (req: FastifyRequest) => Promise<{ sub?: unknown } | undefined>

/** The bucket a request counts against. A token only names a user once its
 *  signature checks out, so made-up tokens can't buy fresh allowances. */
export async function rateLimitKey(req: FastifyRequest, verify: Verifier): Promise<string> {
  if (/^Bearer\s+\S/i.test(req.headers.authorization ?? '')) {
    try {
      const sub = (await verify(req))?.sub
      if (typeof sub === 'string' && sub) return `user:${sub}`
    } catch { /* not a valid token: count it by address */ }
  }
  return `ip:${req.ip}`
}

/** Check the bearer token with the auth plugin's key, without touching req.user. */
export const jwtVerifier: Verifier = async (req) => {
  const r = req as FastifyRequest & { jwtVerify?: () => Promise<unknown> }
  if (typeof r.jwtVerify !== 'function') return undefined
  const before = (req as { user?: unknown }).user
  try {
    const decoded = await r.jwtVerify() as { payload?: { sub?: unknown }; sub?: unknown }
    return decoded?.payload ?? decoded
  } finally {
    (req as { user?: unknown }).user = before
  }
}
