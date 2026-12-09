'use client'
import { useEffect, useState, useCallback } from 'react'
import Keycloak from 'keycloak-js'
import { saveAuthToken, clearAuthToken, getAuthToken, getTokenExpiry, refreshAccessToken, saveIdToken, getIdToken, saveRefreshToken } from '@/lib/auth'
import { trpc } from '@/lib/trpc-client'

const KC_URL       = process.env.NEXT_PUBLIC_KEYCLOAK_URL       ?? 'http://localhost:8080'
const KC_REALM     = process.env.NEXT_PUBLIC_KEYCLOAK_REALM     ?? 'pubflow'
const KC_CLIENT_ID = process.env.NEXT_PUBLIC_KEYCLOAK_CLIENT_ID ?? 'pubflow-web'

let kc: Keycloak | null = null
let kcInitPromise: Promise<boolean> | null = null

function getKC() {
  if (!kc) kc = new Keycloak({ url: KC_URL, realm: KC_REALM, clientId: KC_CLIENT_ID })
  return kc
}

// `Keycloak.init()` may only be called once per instance, but React 18's
// Strict Mode (on by default in Next.js dev) deliberately double-invokes
// effects — mount, discard, mount again. A plain boolean guard here used
// to make the *second* invocation take a synchronous shortcut
// (`k.authenticated` read immediately) instead of awaiting the real
// exchange the *first* invocation had already kicked off — and since that
// real exchange is async, the shortcut routinely read `false` before it
// resolved, losing a login that had just actually succeeded. Confirmed
// live: intermittent (not every time) failures on /auth/callback despite
// Keycloak having issued a real authorization code. Sharing the init
// *promise* itself means every caller — the double-invoked effect below,
// and the login button's handler — awaits the exact same outcome instead
// of racing a second, premature one.
function ensureKeycloakInit(options: Parameters<Keycloak['init']>[0]): Promise<boolean> {
  if (!kcInitPromise) kcInitPromise = getKC().init(options)
  return kcInitPromise
}

export interface AuthUser {
  id: string; email: string; firstName?: string
  lastName?: string; role: string; tenantId: string
  // Set for a vendor organisation's staff (outsourced production).
  vendorId?: string | null
}

// The Keycloak token only ever carries Keycloak's own built-in roles
// (offline_access, uma_authorization, default-roles-pubflow) — pubflow-web
// has no protocol mapper exposing the app's own role, and the DB role can
// change (tenant.updateUserRole) without Keycloak's realm role assignment
// ever being touched. So the token is never a reliable source for "what is
// this user's PubFlow role" — only the database is. These helpers extract
// just enough from the token to know a session exists (id/email, to decide
// `authed`); the actual profile/role always comes from trpc.user.me below.
function hasValidSession(claims: Record<string, unknown>): boolean {
  return typeof claims['sub'] === 'string' && typeof claims['email'] === 'string'
}

function saveToken(token: string) {
  try { localStorage.setItem('pubflow_token', token) } catch { /* no-op in SSR */ }
}

function clearToken() {
  try { localStorage.removeItem('pubflow_token') } catch { /* no-op in SSR */ }
}

function parseJwtPayload(token: string): Record<string, unknown> | null {
  const parts = token.split('.')
  if (parts.length < 2) return null

  try {
    const payload = parts[1].replace(/-/g, '+').replace(/_/g, '/')
    const padded = payload.padEnd(Math.ceil(payload.length / 4) * 4, '=')
    const decoded = decodeURIComponent(escape(atob(padded)))
    return JSON.parse(decoded)
  } catch {
    return null
  }
}

export function useAuth() {
  const [ready,  setReady]  = useState(false)
  const [authed, setAuthed] = useState(false)

  useEffect(() => {
    if (typeof window === 'undefined') return

    const token = getAuthToken()
    const isCallback = window.location.pathname === '/auth/callback'

    if (token && !isCallback) {
      const exp = getTokenExpiry(token)
      const expired = exp > 0 && Date.now() / 1000 > exp

      if (expired) {
        // Silently try to refresh before giving up
        refreshAccessToken().then(fresh => {
          const t = fresh ?? token
          const claims = parseJwtPayload(t)
          if (claims && fresh && hasValidSession(claims)) {
            setAuthed(true)
          } else {
            clearAuthToken()
          }
          setReady(true)
        })
        return
      }

      const claims = parseJwtPayload(token)
      if (claims && hasValidSession(claims)) {
        setAuthed(true)
      }

      setReady(true)
      return
    }

    if (!isCallback) {
      setReady(true)
      return
    }

    const k = getKC()
    const initPromise = ensureKeycloakInit({
      onLoad: 'check-sso',
      pkceMethod: 'S256',
      checkLoginIframe: false,
      silentCheckSsoFallback: false,
    })

    let intervalId: ReturnType<typeof setInterval> | null = null

    initPromise
      .then((ok) => {
        if (ok && k.token && k.tokenParsed) {
          saveAuthToken(k.token)
          if (k.idToken) saveIdToken(k.idToken)
          // refreshAccessToken() relies on this, but it was never saved —
          // so once the short-lived access token expired, every page load
          // signed the user out instead of quietly renewing the session.
          if (k.refreshToken) saveRefreshToken(k.refreshToken)
          setAuthed(true)

          intervalId = setInterval(() => {
            k.updateToken(60)
              .then((refreshed) => {
                if (refreshed && k.token) saveAuthToken(k.token)
                if (refreshed && k.refreshToken) saveRefreshToken(k.refreshToken)
                if (refreshed && k.idToken) saveIdToken(k.idToken)
              })
              .catch(() => console.warn('Token refresh failed'))
          }, 30_000)
        }
      })
      .catch(() => console.warn('Keycloak not available'))
      .finally(() => setReady(true))

    return () => { if (intervalId !== null) clearInterval(intervalId) }
  }, [])

  // `keycloak-js`'s `login()` only builds a PKCE code_challenge when the
  // instance's `pkceMethod` is already set — and that's set by `.init()`,
  // never by `.login()` itself (confirmed against keycloak-js's own
  // source: pkceMethod lives on KeycloakInitOptions, not
  // KeycloakLoginOptions). On this page, `.init()` has normally never run
  // yet (the effect above only calls it on /auth/callback), so a bare
  // `getKC().login(...)` silently omits code_challenge entirely — Keycloak
  // then rejects the request outright ("Missing parameter:
  // code_challenge_method") since pubflow-web requires PKCE. Confirmed
  // live before this fix: every SSO attempt failed this way.
  //
  // Fix: initialize (idempotently — see ensureKeycloakInit) with
  // onLoad: 'login-required' — init() itself performs the (correctly
  // PKCE'd) redirect when the user isn't already authenticated, so this
  // call normally never resolves; the page navigates away first. If
  // something *else* already initialized this singleton earlier in the
  // same SPA session, pkceMethod is already set and ensureKeycloakInit
  // just returns that same (resolved) promise instead of calling init()
  // a second time.
  const login = useCallback(async () => {
    await ensureKeycloakInit({
      onLoad: 'login-required',
      pkceMethod: 'S256',
      redirectUri: `${window.location.origin}/auth/callback`,
      checkLoginIframe: false,
      silentCheckSsoFallback: false,
    })
  }, [])

  // Keycloak-js's own `.logout()` needs `.init()` to have actually resolved
  // first — it builds the logout URL from state (authServerUrl/realm/
  // endpoints) that only `init()` sets up, never the constructor. Most
  // pages (anything loaded from a localStorage token, i.e. everywhere
  // except /auth/callback) never call init() at all, so `kcInitPromise` was
  // null there and this used to skip Keycloak's logout endpoint entirely —
  // clearing only our own app token while Keycloak's own SSO session
  // cookie stayed alive. Clicking "Sign In" again then silently
  // re-authenticated as the same user with no password prompt, since the
  // browser still had a valid Keycloak session. Confirmed live.
  //
  // Fix: always redirect to Keycloak's real end-session endpoint, built
  // directly from the same config passed to `new Keycloak(...)` — this
  // needs no init() at all, so it works whether or not this page ever
  // initialized the SDK.
  const logout = useCallback(() => {
    // Read the ID token before clearing it — without `id_token_hint`,
    // Keycloak can't tell this request apart from anyone just linking to
    // the logout endpoint, so it shows its own "Do you want to log out?"
    // confirmation page instead of ending the session right away.
    // Confirmed live: omitting it turned one click into two, with a
    // jarring, unbranded Keycloak page in between.
    const idToken = getIdToken()
    clearAuthToken()
    const redirectUri = window.location.origin
    let logoutUrl = `${KC_URL}/realms/${KC_REALM}/protocol/openid-connect/logout`
      + `?client_id=${encodeURIComponent(KC_CLIENT_ID)}`
      + `&post_logout_redirect_uri=${encodeURIComponent(redirectUri)}`
    if (idToken) logoutUrl += `&id_token_hint=${encodeURIComponent(idToken)}`
    window.location.href = logoutUrl
  }, [])

  // The database is the only source of truth for role/profile — see the
  // note above hasValidSession. `enabled: authed` means this only ever
  // fires once a session is confirmed, and React Query dedupes it across
  // every component calling useAuth() at once.
  const meQuery = trpc.user.me.useQuery(undefined, {
    enabled: authed,
    staleTime: 60_000,
  })

  const user: AuthUser | null = meQuery.data
    ? {
        id:        meQuery.data.id,
        email:     meQuery.data.email,
        firstName: meQuery.data.firstName ?? undefined,
        lastName:  meQuery.data.lastName ?? undefined,
        role:      meQuery.data.role,
        tenantId:  meQuery.data.tenantId,
        vendorId:  meQuery.data.vendorId,
      }
    : null

  return { ready, authed, user, login, logout }
}