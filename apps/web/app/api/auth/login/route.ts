import { createHash, randomBytes } from 'node:crypto'
import { NextResponse, type NextRequest } from 'next/server'
import { LOGIN_COOKIE } from '@/lib/auth-cookies'
import { KC_CLIENT_ID, KC_OIDC, cookieOptions, publicOrigin, safeRedirect } from '@/lib/auth-server'

export const dynamic = 'force-dynamic'

export function GET(req: NextRequest) {
  const origin = publicOrigin(req)
  const state = randomBytes(16).toString('base64url')
  const verifier = randomBytes(32).toString('base64url')
  const next = safeRedirect(req.nextUrl.searchParams.get('redirect'), origin)

  const url = new URL(`${KC_OIDC}/auth`)
  url.search = new URLSearchParams({
    client_id: KC_CLIENT_ID,
    redirect_uri: `${origin}/auth/callback`,
    response_type: 'code',
    scope: 'openid',
    state,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
    // Keycloak's own change-password page; it comes back like a sign-in.
    ...(req.nextUrl.searchParams.get('action') === 'password' ? { kc_action: 'UPDATE_PASSWORD' } : {}),
  }).toString()

  const res = NextResponse.redirect(url)
  res.cookies.set(LOGIN_COOKIE, JSON.stringify({ state, verifier, next }), { ...cookieOptions(req), maxAge: 1800 })
  res.headers.set('Cache-Control', 'no-store')
  return res
}
