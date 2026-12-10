// Names only, so the edge middleware can import this without pulling in the
// server code that reads and writes these cookies (lib/auth-server.ts).
// Both are HttpOnly: page scripts can never read them.
export const SESSION_COOKIE = 'pubflow_session'  // access token
export const REFRESH_COOKIE = 'pubflow_refresh'  // refresh token
export const LOGIN_COOKIE   = 'pubflow_login'    // state + PKCE verifier while signing in

/** Where sign-in errors send people (see app/login/page.tsx). */
export const LOGIN_FAILED_PATH = '/login?error=1'
