#!/usr/bin/env node
// pnpm staging <command>. See docs/staging-environment.md.
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const ENV_FILE = path.join(ROOT, '.env.staging')
const [command = 'help', ...args] = process.argv.slice(2)
const option = (name) => args.find(a => a.startsWith(`--${name}=`))?.split('=').slice(1).join('=')
const fail = (message) => { console.error(message); process.exit(1) }

const HELP = `pnpm staging <command>

  init    create .env.staging with fresh secrets (up does this for you)
            --full                        run everything, document editor included
            --domain=staging.example.com  on a real server, with https
  up      build and start staging, or update it to the current code
            --no-build                    start without rebuilding
  test    check that staging works
  status  what is running, and the addresses
  logs    follow the logs (add a service name for just one)
  down    stop staging, keeping its data
  reset   stop staging and delete ALL its data (needs --yes)`

const secret = () => randomBytes(24).toString('hex')

function init() {
  if (existsSync(ENV_FILE)) fail('.env.staging already exists. Edit it, or delete it to start again.')
  const domain = option('domain')
  const full = args.includes('--full') || !!domain
  const local = !domain
  writeFileSync(ENV_FILE, `# Staging settings, made by \`pnpm staging init\`. Holds secrets: never commit.

# ── Addresses ──
STAGING_DOMAIN=${domain ?? 'staging.localhost'}
STAGING_SCHEME=${local ? 'http' : 'https'}
STAGING_TLS=${!local}
STAGING_PORT=${local ? 8090 : 443}
STAGING_PORT_SUFFIX=${local ? ':8090' : ''}
# 127.0.0.1 = this machine only. 0.0.0.0 = anyone who can reach it.
STAGING_BIND=${local ? '127.0.0.1' : '0.0.0.0'}
STAGING_MAIL_PORT=8026
# "full" runs the document editor and converters too. Empty borrows the
# converters already running for development.
COMPOSE_PROFILES=${full ? 'full' : ''}

# ── Secrets (the database ones are fixed once staging has data) ──
POSTGRES_PASSWORD=${secret()}
REDIS_PASSWORD=${secret()}
MINIO_ACCESS_KEY=pubflow_staging
MINIO_SECRET_KEY=${secret()}
KEYCLOAK_ADMIN_PASSWORD=${secret()}
ONLYOFFICE_JWT_SECRET=${secret()}
# Every test account signs in with this password.
SEED_PASSWORD=Staging-${randomBytes(9).toString('base64url')}

# ── Outside services: optional, TEST credentials only ──
ANTHROPIC_API_KEY_STAGING=
STRIPE_SECRET_KEY=
STRIPE_WEBHOOK_SECRET=
STRIPE_PRICE_PROFESSIONAL=
STRIPE_PRICE_ENTERPRISE=
COPYLEAKS_API_KEY=
COPYLEAKS_EMAIL=
CROSSREF_LOGIN_ID=
CROSSREF_LOGIN_PASSWORD=
SENTRY_DSN=
`, { mode: 0o600 })
  console.log('Created .env.staging')
}

function loadEnv() {
  if (!existsSync(ENV_FILE)) fail('No .env.staging yet. Run: pnpm staging init')
  const env = {}
  for (const line of readFileSync(ENV_FILE, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^([A-Z_]+)=(.*)$/)
    if (m) env[m[1]] = m[2].trim()
  }
  if (/^[sr]k_live_/.test(env.STRIPE_SECRET_KEY ?? '')) {
    fail('STRIPE_SECRET_KEY in .env.staging is a LIVE key. Staging would take real money; use a test key (sk_test_…).')
  }
  const full = env.COMPOSE_PROFILES === 'full'
  const tool = (name, port, devPort = port) => full ? `http://${name}:${port}` : `http://host.docker.internal:${devPort}`
  return {
    PANDOC_SERVICE_URL:      tool('pandoc', 4000),
    LATEX_SERVICE_URL:       tool('latex', 5001),
    SCRIBUS_SERVICE_URL:     tool('scribus', 5000),
    PREFLIGHT_SERVICE_URL:   tool('preflight', 4200),
    IMAGE_SERVICE_URL:       tool('image', 5002),
    IDML_SERVICE_URL:        tool('idml', 4100),
    XMLVALIDATE_SERVICE_URL: tool('xmlvalidate', 4300),
    LANGUAGETOOL_URL:        tool('languagetool', 8010, 8082),
    ...env,
  }
}

let env
function compose(composeArgs, { allowFail, ...opts } = {}) {
  // Values from .env.staging win over anything set in this terminal.
  const r = spawnSync('docker', ['compose', '--env-file', ENV_FILE, '-f', 'infra/staging/docker-compose.yml', ...composeArgs],
    { cwd: ROOT, stdio: 'inherit', env: { ...process.env, ...env }, ...opts })
  if (r.error) fail(`Could not run docker: ${r.error.message}`)
  if (r.status !== 0 && !allowFail) process.exit(r.status ?? 1)
  return r.status ?? 1
}

const url = (name) => `${env.STAGING_SCHEME}://${name}.${env.STAGING_DOMAIN}${env.STAGING_PORT_SUFFIX ?? ''}`
function showAddresses() {
  console.log(`
  Staging    ${url('app')}
  Email      http://127.0.0.1:${env.STAGING_MAIL_PORT}  (every email staging sends)
  Sign in    editor@demo-journal.local, author@demo-journal.local, …
  Password   SEED_PASSWORD in .env.staging
  Editor     ${env.COMPOSE_PROFILES === 'full' ? 'on' : 'off (needs full mode)'}`)
}

switch (command) {
  case 'init':
    init()
    break

  case 'up':
    if (!existsSync(ENV_FILE)) init()
    env = loadEnv()
    // One at a time: building them together runs a small machine out of memory.
    if (!args.includes('--no-build')) for (const s of ['api', 'worker', 'web']) compose(['build', s])
    compose(['up', '-d', '--wait', 'postgres', 'redis', 'minio', 'keycloak', 'mailpit', 'caddy'])
    compose(['--profile', 'setup', 'run', '--rm', 'setup'])
    compose(['up', '-d', '--wait', '--wait-timeout', '300'])
    showAddresses()
    break

  case 'test':
    env = loadEnv()
    process.exitCode = compose(
      ['exec', '-T', '-e', `SEED_PASSWORD=${env.SEED_PASSWORD}`, '-e', `REALM_URL=${url('auth')}/realms/pubflow`,
        'api', 'node', '--input-type=module', '-'],
      { input: readFileSync(path.join(ROOT, 'infra/staging/smoke.mjs')), stdio: ['pipe', 'inherit', 'inherit'], allowFail: true })
    break

  case 'status':
    env = loadEnv()
    compose(['ps'])
    showAddresses()
    break

  case 'logs':
    env = loadEnv()
    compose(['logs', '-f', '--tail', '100', ...args], { allowFail: true })
    break

  case 'down':
    env = loadEnv()
    compose(['--profile', 'full', '--profile', 'setup', 'down'])
    break

  case 'reset':
    if (!args.includes('--yes')) fail('This deletes every staging submission, file and account. Run: pnpm staging reset --yes')
    env = loadEnv()
    compose(['--profile', 'full', '--profile', 'setup', 'down', '-v'])
    break

  default:
    console.log(HELP)
    if (command !== 'help') process.exitCode = 1
}
