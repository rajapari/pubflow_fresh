// Runs inside the API image before the apps start (see `setup` in
// docker-compose.yml). Safe to run again: every step brings staging to the
// same state.
import { execSync } from 'node:child_process'

const { KEYCLOAK_URL, KEYCLOAK_REALM, KEYCLOAK_ADMIN_USER, KEYCLOAK_ADMIN_PASSWORD, APP_URL } = process.env
const db = (script) => execSync(`pnpm --filter @pubflow/db ${script}`, { cwd: '/app', stdio: 'inherit' })

async function call(url, init) {
  const res = await fetch(url, { signal: AbortSignal.timeout(15000), ...init })
  if (!res.ok) throw new Error(`${init?.method ?? 'GET'} ${url} answered ${res.status}: ${await res.text()}`)
  return res.status === 204 ? null : res.json()
}

console.log('1/3 Database migrations')
db('db:migrate')

console.log('2/3 Login addresses')
// The realm file is written for localhost. Keycloak only imports it once, so
// the addresses are set here, every time.
const { access_token } = await call(`${KEYCLOAK_URL}/realms/master/protocol/openid-connect/token`, {
  method: 'POST',
  body: new URLSearchParams({
    grant_type: 'password', client_id: 'admin-cli', username: KEYCLOAK_ADMIN_USER, password: KEYCLOAK_ADMIN_PASSWORD,
  }),
})
const headers = { Authorization: `Bearer ${access_token}`, 'Content-Type': 'application/json' }
const admin = `${KEYCLOAK_URL}/admin/realms/${KEYCLOAK_REALM}`
const [client] = await call(`${admin}/clients?clientId=pubflow-web`, { headers })
if (!client) throw new Error('Keycloak has no pubflow-web client: the realm was not imported')
await call(`${admin}/clients/${client.id}`, {
  method: 'PUT',
  headers,
  body: JSON.stringify({
    ...client,
    redirectUris: [`${APP_URL}/*`],
    webOrigins: [APP_URL],
    attributes: { ...client.attributes, 'post.logout.redirect.uris': '+' },
  }),
})

console.log('3/3 Test accounts')
db('db:seed')
