import { NextResponse, type NextRequest } from 'next/server'
import { REFRESH_COOKIE } from '@/lib/auth-cookies'
import { KC_CLIENT_ID, KC_OIDC, clearSession, isSameOrigin, publicOrigin } from '@/lib/auth-server'

export const dynamic = 'force-dynamic'

/** Ends the Keycloak session too: otherwise "Sign in" would let the next
 *  person at this computer straight back in without a password. */
export async function POST(req: NextRequest) {
  if (!isSameOrigin(req)) return NextResponse.json({ error: 'Forbidden' }, { status: 403 })

  let ended = false
  const refreshToken = req.cookies.get(REFRESH_COOKIE)?.value
  if (refreshToken) {
    try {
      const r = await fetch(`${KC_OIDC}/logout`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: KC_CLIENT_ID, refresh_token: refreshToken }),
        signal: AbortSignal.timeout(5000),
      })
      ended = r.ok
    } catch { /* handled below */ }
  }

  // Couldn't end it from here: send the browser to Keycloak's own sign-out page.
  const url = ended ? '/' : `${KC_OIDC}/logout?${new URLSearchParams({
    client_id: KC_CLIENT_ID, post_logout_redirect_uri: publicOrigin(req),
  })}`
  const res = NextResponse.json({ url }, { headers: { 'Cache-Control': 'no-store' } })
  clearSession(req, res)
  return res
}
