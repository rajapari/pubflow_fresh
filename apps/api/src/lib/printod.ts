import { printMock, runIntegration, type AdapterMode, type CallSubject, type IntegrationCallDb, type PrintOrder } from '@pubflow/types'

// Print-on-demand via Lulu v2 API.
// Lulu credentials are stored per-tenant in TenantSettings (luluClientKey, luluClientSecret, luluPodPackageId)
// or overridden with LULU_CLIENT_KEY / LULU_CLIENT_SECRET / LULU_POD_PACKAGE_ID env vars.

export interface LuluCredentials {
  clientKey:    string
  clientSecret: string
  podPackageId: string
}

// Lulu's sandbox is a separate system with its own keys and no real printing.
const LULU_BASE = { live: 'https://api.lulu.com', sandbox: 'https://api.sandbox.lulu.com' } as const
const tokenUrl = (mode: 'live' | 'sandbox') => `${LULU_BASE[mode]}/auth/realms/glasstree/protocol/openid-connect/token`
const jobsUrl  = (mode: 'live' | 'sandbox') => `${LULU_BASE[mode]}/print-jobs/`

/** Until J2 brings real addresses, orders go to the publisher's own. */
export const PLACEHOLDER_ADDRESS = {
  name:         'PubFlow Distribution',
  street1:      '123 Publisher Ave',
  city:         'San Francisco',
  country_code: 'US',
  postcode:     '94105',
  phone_number: '4155550000',
}

async function getLuluToken(creds: LuluCredentials, mode: 'live' | 'sandbox'): Promise<string> {
  const res = await fetch(tokenUrl(mode), {
    method:  'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type:    'client_credentials',
      client_id:     creds.clientKey,
      client_secret: creds.clientSecret,
    }),
  })
  if (!res.ok) throw new Error(`Lulu auth failed: HTTP ${res.status}`)
  const json = await res.json() as { access_token: string }
  return json.access_token
}

export async function submitToLulu(options: {
  title:        string
  interiorUrl:  string
  coverUrl?:    string
  contactEmail: string
  externalId:   string
  creds:        LuluCredentials
  shippingAddress?: {
    name: string; street1: string; city: string
    country_code: string; postcode: string; phone_number: string
  }
  mode: 'live' | 'sandbox'
}): Promise<{ id: number | string; status: string }> {
  const token = await getLuluToken(options.creds, options.mode)

  const address = options.shippingAddress ?? PLACEHOLDER_ADDRESS

  const body = {
    contact_email:         options.contactEmail,
    external_id:           options.externalId,
    production_delay:      120,
    shipping_option_level: 'MAIL',
    shipping_address:      address,
    line_items: [{
      title:          options.title,
      interior:       options.interiorUrl,
      ...(options.coverUrl ? { cover: options.coverUrl } : {}),
      pod_package_id: options.creds.podPackageId,
      quantity:       1,
    }],
  }

  const res = await fetch(jobsUrl(options.mode), {
    method:  'POST',
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type':  'application/json',
    },
    body: JSON.stringify(body),
  })

  if (!res.ok) {
    const text = await res.text()
    throw new Error(`Lulu print job failed: HTTP ${res.status} — ${text.slice(0, 300)}`)
  }

  return res.json() as Promise<{ id: number | string; status: string }>
}

/** One print order through the adapter layer, recorded on `subject`. Never
 *  retried: Lulu does not deduplicate orders, so a retry could print twice. */
export function printJob(db: IntegrationCallDb, p: {
  tenantId: string
  tenantSlug?: string | null
  subject: CallSubject
  title: string
  interiorUrl: string
  contactEmail: string
  externalId: string
  creds: Partial<LuluCredentials>
}) {
  const configured = Boolean(p.creds.clientKey && p.creds.clientSecret && p.creds.podPackageId)
  const real = (ctx: { mode: AdapterMode }) => {
    if (!configured) throw new Error('Lulu keys and print package are not set up')
    return submitToLulu({
      title: p.title, interiorUrl: p.interiorUrl, contactEmail: p.contactEmail, externalId: p.externalId,
      creds: p.creds as LuluCredentials, mode: ctx.mode === 'live' ? 'live' : 'sandbox',
    })
  }
  const order: PrintOrder = {
    title: p.title, interiorUrl: p.interiorUrl, quantity: 1, externalId: p.externalId, shippingAddress: PLACEHOLDER_ADDRESS,
  }
  return runIntegration(db, {
    service: 'print', operation: 'printJob', tenantId: p.tenantId, subject: p.subject,
    adapter: { tenantSlug: p.tenantSlug, configured },
    request: { title: p.title, quantity: 1, externalId: p.externalId },
    retries: 0,
    ref: r => String(r.id),
    summary: r => ({ id: String(r.id), status: r.status }),
  }, { mock: () => printMock.createJob(order), sandbox: real, live: real })
}
