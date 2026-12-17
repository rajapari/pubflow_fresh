// Integration adapter layer (X3): every outside service PubFlow talks to has
// up to three implementations — live, sandbox (the provider's own test
// system) and mock (a local fake for development and CI). Which one runs is
// chosen by environment variable, per service and optionally per
// organisation, so going live is configuration, not code.
//
//   ADAPTER_<SERVICE>_<TENANT_SLUG>=live   one organisation (canary first)
//   ADAPTER_<SERVICE>=sandbox              everyone, for this service
//   ADAPTER_DEFAULT=mock                   every service (CI sets this)
//
// Service and slug are upper-cased with non-letters as "_"
// (crossref + acme-press → ADAPTER_CROSSREF_ACME_PRESS). "off" is accepted
// too, to switch a service off outright.
//
// With no ADAPTER_ setting the choice is the safe one: a configured service
// uses its provider's test system (or the real service where the provider
// has none); an unconfigured one uses the mock in development and CI, and
// does nothing in production — a mock never pretends to have deposited a
// DOI or sent an invoice on a live site.

export const ADAPTER_MODES = ['live', 'sandbox', 'mock'] as const
export type AdapterMode = typeof ADAPTER_MODES[number]
export type AdapterChoice = AdapterMode | 'off'

export type IntegrationService = {
  key: string
  name: string
  /** Roadmap items that use it. */
  usedBy: string[]
  /** The provider has a test system of its own. */
  hasSandbox: boolean
  /** Implementations PubFlow has today. Mock always exists; live and
   *  sandbox for a service with no feature using it yet arrive with that
   *  feature (the roadmap item in `pending`). */
  built: readonly AdapterMode[]
  /** Environment variables that configure it (an organisation's own
   *  settings can stand in for some of them; callers say so). */
  credentials: readonly string[]
  /** Roadmap item that builds the missing real implementation. */
  pending?: string
}

export const INTEGRATION_SERVICES = {
  crossref:   { key: 'crossref',   name: 'Crossref (DOIs, Crossmark)',  usedBy: ['I1', 'I9', 'D2'], hasSandbox: true,  built: ['mock', 'sandbox', 'live'], credentials: ['CROSSREF_LOGIN_ID', 'CROSSREF_LOGIN_PASSWORD'] },
  similarity: { key: 'similarity', name: 'Similarity check (Copyleaks)', usedBy: ['D6'],            hasSandbox: true,  built: ['mock', 'sandbox', 'live'], credentials: ['COPYLEAKS_EMAIL', 'COPYLEAKS_API_KEY'] },
  print:      { key: 'print',      name: 'Print on demand (Lulu)',      usedBy: ['J2', 'J4'],       hasSandbox: true,  built: ['mock', 'sandbox', 'live'], credentials: ['LULU_CLIENT_KEY', 'LULU_CLIENT_SECRET', 'LULU_POD_PACKAGE_ID'] },
  pmc:        { key: 'pmc',        name: 'PubMed Central',              usedBy: ['I1'],             hasSandbox: false, built: ['mock', 'live'],            credentials: ['PMC_FTP_HOST', 'PMC_FTP_USERNAME', 'PMC_FTP_PASSWORD'] },
  portico:    { key: 'portico',    name: 'Portico',                     usedBy: ['I3'],             hasSandbox: false, built: ['mock'],                    credentials: ['PORTICO_FTP_HOST'], pending: 'I3' },
  clockss:    { key: 'clockss',    name: 'CLOCKSS',                     usedBy: ['I3'],             hasSandbox: false, built: ['mock'],                    credentials: ['CLOCKSS_ENDPOINT'], pending: 'I3' },
  doaj:       { key: 'doaj',       name: 'DOAJ',                        usedBy: ['I3'],             hasSandbox: false, built: ['mock'],                    credentials: ['DOAJ_API_KEY'], pending: 'I3' },
  email:      { key: 'email',      name: 'Email (SMTP)',                usedBy: ['L5', 'K1'],       hasSandbox: true,  built: ['mock', 'sandbox', 'live'], credentials: ['SMTP_HOST'] },
  ai:         { key: 'ai',         name: 'Anthropic API',               usedBy: ['bots'],           hasSandbox: false, built: ['mock', 'live'],            credentials: ['ANTHROPIC_API_KEY_DEV', 'ANTHROPIC_API_KEY_PROD'] },
  payments:   { key: 'payments',   name: 'Payments (Stripe)',           usedBy: ['K-series', 'APC'], hasSandbox: true, built: ['mock', 'sandbox', 'live'], credentials: ['STRIPE_SECRET_KEY'] },
  razorpay:   { key: 'razorpay',   name: 'Razorpay',                    usedBy: ['K6'],             hasSandbox: true,  built: ['mock'],                    credentials: ['RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET'], pending: 'K6' },
  orcid:      { key: 'orcid',      name: 'ORCID sign-in',               usedBy: ['B2', 'C3'],       hasSandbox: true,  built: ['mock'],                    credentials: ['ORCID_CLIENT_ID', 'ORCID_CLIENT_SECRET'], pending: 'B2' },
  esign:      { key: 'esign',      name: 'E-signature',                 usedBy: ['D3'],             hasSandbox: true,  built: ['mock'],                    credentials: ['ESIGN_API_KEY'], pending: 'D3' },
  onix:       { key: 'onix',       name: 'ONIX recipients and ebook distributors', usedBy: ['I4', 'I5'], hasSandbox: false, built: ['mock'],        credentials: ['ONIX_FTP_HOST'], pending: 'I4' },
  forensics:  { key: 'forensics',  name: 'Commercial image forensics',  usedBy: ['D1'],             hasSandbox: false, built: ['mock'],                    credentials: ['FORENSICS_API_KEY'], pending: 'D1' },
} as const satisfies Record<string, IntegrationService>
export type IntegrationKey = keyof typeof INTEGRATION_SERVICES
export const INTEGRATION_KEYS = Object.keys(INTEGRATION_SERVICES) as IntegrationKey[]

type Env = Record<string, string | undefined>
const envName = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]+/g, '_')
const asChoice = (v: string | undefined): AdapterChoice | null => {
  const c = v?.trim().toLowerCase()
  return c === 'live' || c === 'sandbox' || c === 'mock' || c === 'off' ? c : null
}
const isProduction = (env: Env) => env['NODE_ENV'] === 'production'

/** Credentials a service needs from the environment. The AI key depends on
 *  NODE_ENV (a development key with a cost cap outside production). */
export function credentialsFor(service: IntegrationKey, env: Env = process.env): string[] {
  if (service === 'ai') return [isProduction(env) ? 'ANTHROPIC_API_KEY_PROD' : 'ANTHROPIC_API_KEY_DEV']
  return [...INTEGRATION_SERVICES[service].credentials]
}

/** Environment variables still missing for the service (mock needs none).
 *  The CHANGE_ME placeholders from .env.example count as missing. */
export function missingCredentials(service: IntegrationKey, env: Env = process.env): string[] {
  return credentialsFor(service, env).filter(k => !env[k]?.trim() || /CHANGE_ME/i.test(env[k]!))
}

export type AdapterOptions = {
  /** Organisation slug, for per-organisation overrides. */
  tenantSlug?: string | null
  /** Credentials are present (from env or the organisation's settings).
   *  Defaults to "every environment credential is set". */
  configured?: boolean
}

/** Which implementation runs for a service, for one organisation. */
export function adapterMode(service: IntegrationKey, opts: AdapterOptions = {}, env: Env = process.env): AdapterChoice {
  const svc: IntegrationService = INTEGRATION_SERVICES[service]
  const base = `ADAPTER_${envName(service)}`
  const explicit = (opts.tenantSlug ? asChoice(env[`${base}_${envName(opts.tenantSlug)}`]) : null) ?? asChoice(env[base])
  if (explicit) return explicit

  const configured = opts.configured ?? missingCredentials(service, env).length === 0
  // Without a real implementation to use: mock in development, nothing in production.
  const fallback: AdapterChoice = isProduction(env) ? 'off' : 'mock'

  // Settings that existed before adapters keep their meaning.
  if (configured && service === 'crossref' && env['CROSSREF_TEST_MODE'] !== undefined) {
    return env['CROSSREF_TEST_MODE'] === 'false' ? 'live' : 'sandbox'
  }
  if (configured && service === 'similarity' && env['COPYLEAKS_SANDBOX'] !== undefined) {
    return env['COPYLEAKS_SANDBOX'] === 'false' ? 'live' : 'sandbox'
  }

  const def = asChoice(env['ADAPTER_DEFAULT'])
  if (def === 'sandbox') return svc.built.includes('sandbox') ? 'sandbox' : 'mock'
  if (def === 'live') return svc.built.includes('live') ? 'live' : fallback
  if (def) return def

  if (!configured) return fallback
  if (svc.built.includes('sandbox')) return 'sandbox'
  // Going live by accident is never the default for a provider that offers
  // a test system: only providers without one run live on credentials alone.
  if (!svc.hasSandbox && svc.built.includes('live')) return 'live'
  return fallback
}

/** Stripe keys say which system they belong to; refusing a mismatch keeps
 *  a test setup from ever charging a real card (and the reverse). */
export function stripeKeyProblem(key: string | undefined, mode: AdapterMode): string | null {
  if (mode === 'mock') return null
  if (!key) return 'Stripe is not set up (STRIPE_SECRET_KEY missing)'
  const want = mode === 'live' ? 'live' : 'test'
  return new RegExp(`^(sk|rk)_${want}_`).test(key) ? null : `Payments are set to ${modeLabel(mode).toLowerCase()} but STRIPE_SECRET_KEY is not a ${want} key`
}

export function modeLabel(mode: AdapterChoice): string {
  return mode === 'live' ? 'Live' : mode === 'sandbox' ? 'Test system' : mode === 'mock' ? 'Mock (no real call)' : 'Off'
}

// ── Recording every call ─────────────────────────────────

export const INTEGRATION_CALL_STATUSES = ['PENDING', 'SUCCEEDED', 'FAILED', 'RETRYING'] as const
export type IntegrationCallStatus = typeof INTEGRATION_CALL_STATUSES[number]

/** What a call concerns: the record its status is shown on. */
export type CallSubject = {
  type: 'submission' | 'issue' | 'publication' | 'tenant'
  id: string
  /** The article, when there is one, so it shows on the article's page. */
  submissionId?: string | null
}

// Minimal view of the Prisma client (kept structural so this package needn't
// depend on the generated client).
export type IntegrationCallDb = {
  integrationCall: {
    create: (args: any) => Promise<{ id: string }>
    update: (args: any) => Promise<unknown>
  }
}

type Json = string | number | boolean | null | Json[] | { [k: string]: Json }

export type CallContext = { mode: AdapterMode; attempt: number }
export type Implementations<T> = Partial<Record<AdapterMode, (ctx: CallContext) => Promise<T>>>

export type IntegrationCallOptions<T> = {
  service: IntegrationKey
  /** What is being done, e.g. "deposit", "printJob", "scan". */
  operation: string
  tenantId?: string | null
  subject: CallSubject
  adapter?: AdapterOptions
  /** Short, secret-free description of what was sent. */
  request?: Json
  /** Extra attempts after a failure. Leave at 0 where repeating is unsafe
   *  (an order or a charge that the provider would not deduplicate). */
  retries?: number
  retryDelayMs?: number
  /** Provider's id for what was created (batch, job, invoice…). */
  ref?: (result: T) => string | null | undefined
  /** Short, secret-free description of the answer. */
  summary?: (result: T) => Json
  env?: Env
}

export type IntegrationCallResult<T> =
  | { mode: 'off'; ok: false; skipped: true; callId: null }
  | { mode: AdapterMode; ok: true; result: T; callId: string | null }
  | { mode: AdapterMode; ok: false; error: string; callId: string | null }

const clip = (s: string, n = 2000) => (s.length > n ? `${s.slice(0, n)}…` : s)

/** Run one call to an outside service through the implementation its mode
 *  selects, recording PENDING → (RETRYING →) SUCCEEDED or FAILED against
 *  the object it concerns. Never throws: callers read `ok`. A failure to
 *  record never stops the call itself. */
export async function runIntegration<T>(
  db: IntegrationCallDb,
  opts: IntegrationCallOptions<T>,
  impls: Implementations<T>,
): Promise<IntegrationCallResult<T>> {
  const env = opts.env ?? process.env
  const mode = adapterMode(opts.service, opts.adapter, env)
  if (mode === 'off') return { mode, ok: false, skipped: true, callId: null }

  const record = async (fn: () => Promise<unknown>) => { try { return await fn() } catch (err) { console.error(`[integration] could not record ${opts.service}.${opts.operation}:`, String(err)); return null } }
  const created = await record(() => db.integrationCall.create({
    data: {
      tenantId: opts.tenantId ?? null,
      service: opts.service,
      mode,
      operation: opts.operation,
      subjectType: opts.subject.type,
      subjectId: opts.subject.id,
      submissionId: opts.subject.submissionId ?? (opts.subject.type === 'submission' ? opts.subject.id : null),
      status: 'PENDING',
      request: opts.request ?? undefined,
    },
  })) as { id: string } | null
  const callId = created?.id ?? null
  const update = (data: Record<string, unknown>) => callId ? record(() => db.integrationCall.update({ where: { id: callId }, data })) : Promise.resolve(null)

  const impl = impls[mode]
  if (!impl) {
    const svc: IntegrationService = INTEGRATION_SERVICES[opts.service]
    const error = `${svc.name} has no ${modeLabel(mode).toLowerCase()} implementation${svc.pending ? ` yet (built with ${svc.pending})` : ''}`
    await update({ status: 'FAILED', attempts: 0, error, finishedAt: new Date() })
    return { mode, ok: false, error, callId }
  }

  const attempts = 1 + Math.max(0, opts.retries ?? 0)
  let lastError = ''
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const result = await impl({ mode, attempt })
      await update({
        status: 'SUCCEEDED', attempts: attempt, error: null, finishedAt: new Date(),
        externalRef: opts.ref ? (opts.ref(result) ?? null) : null,
        response: opts.summary ? opts.summary(result) : undefined,
      })
      return { mode, ok: true, result, callId }
    } catch (err) {
      lastError = clip(err instanceof Error ? err.message : String(err))
      if (attempt < attempts) {
        await update({ status: 'RETRYING', attempts: attempt, error: lastError })
        await new Promise(r => setTimeout(r, (opts.retryDelayMs ?? 1000) * attempt))
      }
    }
  }
  await update({ status: 'FAILED', attempts, error: lastError, finishedAt: new Date() })
  return { mode, ok: false, error: lastError, callId }
}

/** A provider that calls us back with its result (Copyleaks) needs our
 *  public address, and refuses a local one ("Cannot be internal ip"). */
export function isPublicUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.replace(/^\[|\]$/g, '')
    if (host === '::1' || !host.includes('.')) return false // localhost, docker/cluster service names
    return !/^(127|10|0|169\.254|192\.168|172\.(1[6-9]|2\d|3[01]))\./.test(host) && !/\.(local|localhost|internal)$/.test(host)
  } catch { return false }
}

/** Why a service that is set up still can't run here, or null. */
export function adapterBlocked(service: IntegrationKey, mode: AdapterChoice, env: Env = process.env): string | null {
  if (service === 'similarity' && (mode === 'sandbox' || mode === 'live')) {
    const api = env['API_URL'] ?? 'http://localhost:3001'
    if (!isPublicUrl(api)) {
      return `Copyleaks sends each result back to PubFlow, so it needs a public web address, but API_URL is ${api}. Scans are skipped until API_URL is public (a tunnel will do), or set ADAPTER_SIMILARITY=mock to use the mock.`
    }
  }
  return null
}
