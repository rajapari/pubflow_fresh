'use client'

// Nothing about the session itself is available to page scripts: the tokens
// are in HttpOnly cookies (lib/auth-server.ts).

/** Sign-in starts on our server, which sends the browser on to Keycloak. */
export function startSignIn(redirect: string | null) {
  window.location.assign(`/api/auth/login${redirect ? `?redirect=${encodeURIComponent(redirect)}` : ''}`)
}

/** Remove the tokens earlier versions left where scripts could read them. */
export function clearLegacyTokens() {
  try {
    for (const key of ['pubflow_token', 'pubflow_refresh_token', 'pubflow_id_token']) localStorage.removeItem(key)
    document.cookie = 'pubflow_token=; path=/; max-age=0'
  } catch { /* storage blocked: nothing to remove */ }
}
