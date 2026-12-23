// Creating demo sign-ins in Keycloak, shared by the seed scripts.

// Staging sets this: the seeded passwords are public knowledge, so anywhere
// other people can reach uses one of its own for every account.
export const SEED_PASSWORD = process.env.SEED_PASSWORD

// Calls Keycloak Admin REST API to create a user and return their keycloakId.
// Returns null (with a warning) if Keycloak is not reachable — seed continues without user creation.
export async function createKeycloakUser(
  email: string,
  firstName: string,
  lastName: string,
  defaultPassword: string,
): Promise<string | null> {
  const password    = SEED_PASSWORD ?? defaultPassword
  const KC_URL      = process.env.KEYCLOAK_URL            ?? 'http://localhost:8080'
  const KC_REALM    = process.env.KEYCLOAK_REALM          ?? 'pubflow'
  const KC_ADMIN_PW = process.env.KEYCLOAK_ADMIN_PASSWORD ?? 'Admin@PubFlow2025'

  try {
    // 1. Get admin token from master realm
    const tokenRes = await fetch(
      `${KC_URL}/realms/master/protocol/openid-connect/token`,
      {
        method:  'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'password',
          client_id:  'admin-cli',
          username:   'admin',
          password:   KC_ADMIN_PW,
        }),
        signal: AbortSignal.timeout(15000),
      },
    )
    if (!tokenRes.ok) {
      console.warn(`⚠️  Keycloak admin token failed (${tokenRes.status}) — skipping user creation`)
      return null
    }
    const { access_token } = await tokenRes.json() as { access_token: string }

    // 2. Create user
    const createRes = await fetch(
      `${KC_URL}/admin/realms/${KC_REALM}/users`,
      {
        method:  'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${access_token}` },
        body: JSON.stringify({
          username:      email,
          email,
          firstName,
          lastName,
          enabled:       true,
          emailVerified: true,
          credentials:   [{ type: 'password', value: password, temporary: false }],
        }),
      },
    )

    if (createRes.status === 409) {
      // User already exists — fetch their ID and force-reset the password so
      // the credentials we print are always valid regardless of prior state
      const searchRes = await fetch(
        // exact=true is critical: Keycloak's default email search is substring
        // matching, so "editor@…" would also match "copyeditor@…" and hand
        // back the wrong account's ID.
        `${KC_URL}/admin/realms/${KC_REALM}/users?email=${encodeURIComponent(email)}&exact=true`,
        { headers: { Authorization: `Bearer ${access_token}` } },
      )
      const users = await searchRes.json() as Array<{ id: string }>
      if (users.length > 0) {
        await fetch(
          `${KC_URL}/admin/realms/${KC_REALM}/users/${users[0].id}/reset-password`,
          {
            method:  'PUT',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${access_token}` },
            body:    JSON.stringify({ type: 'password', value: password, temporary: false }),
          },
        )
        return users[0].id
      }
      return null
    }

    if (!createRes.ok) {
      console.warn(`⚠️  Could not create Keycloak user ${email}: ${createRes.status}`)
      return null
    }

    // 3. Extract user ID from Location header
    const location = createRes.headers.get('Location') ?? ''
    const keycloakId = location.split('/').pop() ?? ''
    return keycloakId || null

  } catch (err: any) {
    console.warn(`⚠️  Keycloak not reachable (${err.message}) — skipping user creation`)
    console.warn('    Start Docker services first: docker compose -f infra/docker/docker-compose.yml up -d')
    return null
  }
}
