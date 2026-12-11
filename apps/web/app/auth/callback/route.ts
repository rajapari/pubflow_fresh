import { NextResponse, type NextRequest } from 'next/server'
import { LOGIN_COOKIE, LOGIN_FAILED_PATH } from '@/lib/auth-cookies'
import { cookieOptions, publicOrigin, readSession, requestTokens, safeRedirect, setSession } from '@/lib/auth-server'

export const dynamic = 'force-dynamic'

// Keycloak sends the browser back here after signing in (registered redirect URI).
export async function GET(req: NextRequest) {
  const origin = publicOrigin(req)
  const go = (path: string) => {
    const res = NextResponse.redirect(new URL(path, origin))
    res.cookies.set(LOGIN_COOKIE, '', { ...cookieOptions(req), maxAge: 0 })
    res.headers.set('Cache-Control', 'no-store')
    return res
  }

  let pending: { state?: string; verifier?: string; next?: string } = {}
  try { pending = JSON.parse(req.cookies.get(LOGIN_COOKIE)?.value ?? '{}') } catch { /* treated as missing */ }

  const code = req.nextUrl.searchParams.get('code')
  if (!code || !pending.verifier || !pending.state || req.nextUrl.searchParams.get('state') !== pending.state) {
    // The Back button can replay this page after a successful sign-in.
    return go((await readSession(req)).token ? '/dashboard' : LOGIN_FAILED_PATH)
  }

  try {
    const tokens = await requestTokens({
      grant_type: 'authorization_code', code,
      code_verifier: pending.verifier,
      redirect_uri: `${origin}/auth/callback`,
    })
    if (!tokens) return go(LOGIN_FAILED_PATH)
    const next = safeRedirect(pending.next, origin)
    const changed = next === '/dashboard/profile' && req.nextUrl.searchParams.get('kc_action_status') === 'success'
    const res = go(changed ? `${next}?password=changed` : next)
    setSession(req, res, tokens)
    return res
  } catch (err) {
    console.error('[auth] sign-in failed:', err instanceof Error ? err.message : err)
    return go(LOGIN_FAILED_PATH)
  }
}
