// Mock implementations of every outside service (X3). Local fakes for
// development and CI: deterministic, no network, and each checks the shape
// of what it is given the way the real service would reject it, so a
// workflow that passes on mocks has sent well-formed requests. Every
// result carries `mock: true` so nothing downstream mistakes it for real.

/** Short stable id from the input (FNV-1a), so the same request gives the
 *  same mock id across runs. */
export function mockId(prefix: string, ...parts: Array<string | number>): string {
  let h = 0x811c9dc5
  for (const ch of parts.join('|')) { h ^= ch.charCodeAt(0); h = Math.imul(h, 0x01000193) >>> 0 }
  return `${prefix}_mock_${h.toString(16).padStart(8, '0')}`
}

function need(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(`Mock rejected the request: ${message}`)
}

// ── Crossref ─────────────────────────────────────────────
export const crossrefMock = {
  /** Accepts a deposit the way Crossref's deposit servlet does. */
  async deposit(xml: string, batchId: string) {
    need(/<doi_batch[\s>/]/.test(xml), 'not a Crossref doi_batch')
    need(xml.includes(`<doi_batch_id>${batchId}</doi_batch_id>`), 'batch id missing')
    const dois = [...xml.matchAll(/<doi>([^<]+)<\/doi>/g)].map(m => m[1]!)
    need(dois.length > 0, 'no DOIs in the deposit')
    need(dois.every(d => /^10\.\d{4,9}\/\S+$/.test(d)), 'malformed DOI')
    return { mock: true as const, queued: true, batchId, dois, rawResponse: `Mock deposit received: ${dois.length} DOI(s), batch ${batchId}` }
  },
}

// ── Similarity (Copyleaks) ───────────────────────────────
/** Fixed scores, so tests and demos are predictable. */
export const SIMILARITY_MOCK_SCORE = { aggregatedScore: 12, identicalWords: 85, minorChangedWords: 20, relatedMeaningWords: 15 }
export const similarityMock = {
  async scan(content: Uint8Array, scanId: string) {
    need(content.byteLength > 0, 'empty manuscript')
    need(scanId.length <= 36, 'scan id over 36 characters')
    return {
      mock: true as const,
      scanId,
      score: { ...SIMILARITY_MOCK_SCORE },
      matches: [{ title: 'Mock source (no real check was run)', matchedWords: '85' }],
    }
  },
}

// ── Print on demand (Lulu or any printer) ────────────────
export type PrintOrder = {
  title: string; interiorUrl: string; coverUrl?: string; quantity: number; externalId: string
  shippingAddress: { name: string; street1: string; city: string; country_code: string; postcode: string; phone_number?: string }
}
export const printMock = {
  async createJob(order: PrintOrder) {
    need(order.title.trim(), 'title missing')
    need(/^https?:\/\//.test(order.interiorUrl), 'interior PDF must be a URL')
    need(order.quantity >= 1, 'quantity below 1')
    const a = order.shippingAddress
    need(a.name && a.street1 && a.city && a.postcode && /^[A-Z]{2}$/.test(a.country_code), 'incomplete shipping address')
    return { mock: true as const, id: mockId('print', order.externalId, order.quantity), status: 'CREATED' }
  },
}

// ── PubMed Central, Portico, CLOCKSS (file deliveries) ───
export const pmcMock = {
  async deposit(jatsXml: string, filename: string) {
    need(/<article[\s>/]/.test(jatsXml), 'not a JATS article')
    need(/\.xml$/.test(filename), 'file name must end in .xml')
    return { mock: true as const, filename, bytes: new TextEncoder().encode(jatsXml).byteLength }
  },
}
export const archiveMock = {
  /** Delivery of an article (JATS) to Portico or CLOCKSS. */
  async deliver(target: 'portico' | 'clockss', jatsXml: string, articleId: string) {
    need(/<article[\s>/]/.test(jatsXml), 'not a JATS article')
    return { mock: true as const, target, receipt: mockId(target, articleId), received: new Date().toISOString() }
  },
}

// ── DOAJ ─────────────────────────────────────────────────
export const doajMock = {
  async createArticle(article: { title: string; doi?: string | null; issn?: string | null; url: string }) {
    need(article.title.trim(), 'title missing')
    need(article.issn || article.doi, 'needs an ISSN or a DOI')
    need(/^https?:\/\//.test(article.url), 'full-text URL missing')
    return { mock: true as const, id: mockId('doaj', article.doi ?? article.url), status: 'created' }
  },
}

// ── Email ────────────────────────────────────────────────
export const emailMock = {
  async send(msg: { to: string; subject: string; html: string }) {
    need(/^[^@\s]+@[^@\s]+$/.test(msg.to), 'bad recipient address')
    need(msg.subject.trim(), 'subject missing')
    return { mock: true as const, messageId: mockId('mail', msg.to, msg.subject) }
  },
}

// ── Payments (Stripe invoices) ───────────────────────────
export const paymentsMock = {
  async sendInvoice(inv: { email: string; amountCents: number; currency: string; description: string; metadata: Record<string, string> }) {
    need(inv.amountCents > 0, 'amount must be positive')
    need(/^[a-z]{3}$/.test(inv.currency), 'currency must be a 3-letter code')
    const id = mockId('in', inv.metadata['submissionId'] ?? inv.email, inv.amountCents)
    return { mock: true as const, invoiceId: id, customerId: mockId('cus', inv.email), hostedInvoiceUrl: null as string | null }
  },
}

// ── Razorpay (K6) ────────────────────────────────────────
export const razorpayMock = {
  async createOrder(o: { amountPaise: number; currency: string; receipt: string }) {
    need(Number.isInteger(o.amountPaise) && o.amountPaise >= 100, 'amount below ₹1 (in paise)')
    need(o.receipt.length <= 40, 'receipt over 40 characters')
    return { mock: true as const, id: mockId('order', o.receipt), status: 'created', amount: o.amountPaise, currency: o.currency }
  },
}

// ── ORCID (B2, C3) ───────────────────────────────────────
/** ORCID's own documented example iD (valid checksum). */
export const ORCID_MOCK_ID = '0000-0002-1825-0097'
export const orcidMock = {
  async exchangeCode(code: string) {
    need(code.trim(), 'authorisation code missing')
    return { mock: true as const, orcid: ORCID_MOCK_ID, name: 'Mock Researcher' }
  },
}

// ── E-signature (D3) ─────────────────────────────────────
export const esignMock = {
  async requestSignatures(req: { documentName: string; signers: Array<{ name: string; email: string }> }) {
    need(req.documentName.trim(), 'document name missing')
    need(req.signers.length > 0, 'no signers')
    need(req.signers.every(s => /^[^@\s]+@[^@\s]+$/.test(s.email)), 'bad signer address')
    return { mock: true as const, envelopeId: mockId('env', req.documentName, ...req.signers.map(s => s.email)), status: 'sent' }
  },
}

// ── ONIX recipients (I4, I5) ─────────────────────────────
export const onixMock = {
  async deliver(recipient: string, onixXml: string) {
    need(/<ONIXMessage[\s>/]/.test(onixXml), 'not an ONIX message')
    need(/<Product[\s>/]/.test(onixXml), 'no products')
    return { mock: true as const, recipient, products: (onixXml.match(/<Product[\s>/]/g) ?? []).length, accepted: true }
  },
}

// ── Image forensics (D1) ─────────────────────────────────
export const forensicsMock = {
  async analyse(image: Uint8Array) {
    need(image.byteLength > 0, 'empty image')
    return { mock: true as const, manipulationScore: 0, findings: [] as string[] }
  },
}
