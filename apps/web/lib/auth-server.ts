// Server side of signing in (route handlers only, never imported by a client
// component). The browser is given HttpOnly cookies and nothing else: tokens
// used to sit in localStorage and a script-readable cookie, where any script
// injected into a page could have taken them.
//
//   /api/auth/login    → Keycloak's sign-in page (authorization code + PKCE)
//   /auth/callback     → swaps the code for tokens, sets the cookies
//   /api/trpc/*        → calls the API with the token from the cookie
//   /api/auth/session  → is anyone signed in? (renews the session if needed)
//   /api/auth/logout   → ends the Keycloak session and clears the cookies
import type { NextRequest, NextResponse } from 'next/server'
import { SESSION_COOKIE, REFRESH_COOKIE } from './auth-cookies'

const KC_URL    = process.env.NEXT_PUBLIC_KEYCLOAK_URL       ?? 'http://localhost:8080'
const KC_REALM  = process.env.NEXT_PUBLIC_KEYCLOAK_REALM     ?? 'pubflow'
export const KC_CLIENT_ID = process.env.NEXT_PUBLIC_KEYCLOAK_CLIENT_ID ?? 'pubflow-web'
export const KC_OIDC = `${KC_URL}/realms/${KC_REALM}/protocol/openid-connect`

export interface Tokens { access_token: string; refresh_token?: string; refresh_expires_in?: number }

/** The site's public address. Behind a proxy the server's own address is not it. */
export function publicOrigin(req: NextRequest): string {
  if (process.env.APP_URL) return new URL(process.env.APP_URL).origin
  const host = req.headers.get('x-forwarded-host') ?? req.headers.get('host') ?? req.nextUrl.host
  const proto = (req.headers.get('x-forwarded-proto') ?? req.nextUrl.protocol).split(',')[0]!.replace(':', '').trim()
  return `${proto}://${host}`
}

/** A path on this site, or the dashboard: never another site ("//evil", "/\\evil", "/\t/evil"). */
export function safeRedirect(target: string | null | undefined, origin: string): string {
  if (!target || !target.startsWith('/')) return '/dashboard'
  try {
    const url = new URL(target, origin)
    return url.origin === origin ? `${url.pathname}${url.search}${url.hash}` : '/dashboard'
  } catch { return '/dashboard' }
}

/** Refuse a state-changing request that another website made the browser send. */
export function isSameOrigin(req: NextRequest): boolean {
  const site = req.headers.get('sec-fetch-site')
  if (site) return site === 'same-origin'
  const from = req.headers.get('origin')
  if (!from) return false
  try {
    return new URL(from).host === (req.headers.get('x-forwarded-host') ?? req.headers.get('host'))
  } catch { return false }
}

export const cookieOptions = (req: NextRequest) => ({
  httpOnly: true,
  sameSite: 'lax' as const,
  secure: publicOrigin(req).startsWith('https:'),
  path: '/',
})

/** Seconds until the token expires (0 if it has, or can't be read). */
function secondsLeft(token: string | undefined): number {
  if (!token) return 0
  try {
    const { exp } = JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString()) as { exp?: number }
    return exp ? Math.max(0, Math.floor(exp - Date.now() / 1000)) : 0
  } catch { return 0 }
}

export function setSession(req: NextRequest, res: NextResponse, t: Tokens) {
  const options = cookieOptions(req)
  res.cookies.set(SESSION_COOKIE, t.access_token, { ...options, maxAge: secondsLeft(t.access_token) })
  if (t.refresh_token) {
    res.cookies.set(REFRESH_COOKIE, t.refresh_token, {
      ...options,
      // 0 means "no fixed end": keep it until the browser closes.
      ...(t.refresh_expires_in ? { maxAge: t.refresh_expires_in } : {}),
    })
  }
}

export function clearSession(req: NextRequest, res: NextResponse) {
  for (const name of [SESSION_COOKIE, REFRESH_COOKIE]) res.cookies.set(name, '', { ...cookieOptions(req), maxAge: 0 })
}

/** Ask Keycloak for tokens. null = it said no; throws if it can't be reached. */
export async function requestTokens(params: Record<string, string>): Promise<Tokens | null> {
  const res = await fetch(`${KC_OIDC}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: KC_CLIENT_ID, ...params }),
    signal: AbortSignal.timeout(8000),
    cache: 'no-store',
  })
  if (res.status >= 500) throw new Error(`Keycloak answered ${res.status}`)
  if (!res.ok) return null
  const data = await res.json() as Partial<Tokens>
  return data.access_token ? data as Tokens : null
}

// A page fires several requests at once; they share one renewal.
const renewals = new Map<string, Promise<Tokens | null>>()
function renew(refreshToken: string): Promise<Tokens | null> {
  let pending = renewals.get(refreshToken)
  if (!pending) {
    pending = requestTokens({ grant_type: 'refresh_token', refresh_token: refreshToken })
      .finally(() => renewals.delete(refreshToken))
    renewals.set(refreshToken, pending)
  }
  return pending
}

export interface Session {
  token: string | null
  /** Write any cookie changes onto the response. */
  apply: (res: NextResponse) => void
}

/** The request's access token, renewed first if it is about to run out. */
export async function readSession(req: NextRequest): Promise<Session> {
  const current = req.cookies.get(SESSION_COOKIE)?.value
  const left = secondsLeft(current)
  if (current && left > 60) return { token: current, apply: () => {} }

  const stillGood = current && left > 0 ? current : null
  const refreshToken = req.cookies.get(REFRESH_COOKIE)?.value
  if (!refreshToken) return { token: stillGood, apply: () => {} }
  try {
    const fresh = await renew(refreshToken)
    if (fresh) return { token: fresh.access_token, apply: res => setSession(req, res, fresh) }
    return { token: stillGood, apply: res => { if (!stillGood) clearSession(req, res) } }
  } catch {
    // Keycloak didn't answer: keep the cookies, the next request tries again.
    return { token: stillGood, apply: () => {} }
  }
}
