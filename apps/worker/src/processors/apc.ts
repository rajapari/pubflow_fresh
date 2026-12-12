// ── APC (Article Processing Charge) invoicing bot ────────
// On ACCEPTED, creates (or reuses) a Stripe Customer for the submission's
// author and sends a Stripe Invoice for the publication's configured APC
// amount. collection_method 'send_invoice' — the author gets an emailed
// payment link rather than needing a card already on file, which matches
// how first-time authors actually pay.
//
// From here Stripe owns collection: hosted payment page, receipts, and
// reminder emails (Smart Retries / dunning — configured once in the Stripe
// Dashboard under Settings → Billing → Invoicing, not in this codebase).
// Payment/void/failure status is mirrored back onto Submission.apcReport by
// apps/api/src/routes/webhooks.ts as Stripe's own webhooks fire.
import type { Job } from 'bullmq'
import type { Prisma } from '@pubflow/db'
import Stripe from 'stripe'
import { ApcInvoiceJobSchema, adapterMode, missingCredentials, paymentsMock, runIntegration, stripeKeyProblem, type AdapterMode } from '@pubflow/types'
import { prisma } from '../lib/prisma.js'

type Report = Record<string, unknown>

async function saveReport(submissionId: string, report: Report) {
  const stamped = { ...report, ranAt: new Date().toISOString() }
  await prisma.submission.update({
    where: { id: submissionId },
    data: { apcReport: stamped as Prisma.InputJsonValue },
  })
  return stamped
}

/** The best active agreement covering this author's email domain (or a
 *  parent domain: an agreement for uni.edu covers bio.uni.edu) on this
 *  journal today. */
export async function matchingAgreement(tenantId: string, publicationId: string, email: string) {
  const domain = email.split('@')[1]?.toLowerCase().trim()
  if (!domain) return null
  const now = new Date()
  const agreements = await prisma.institutionalAgreement.findMany({
    where: {
      tenantId, active: true,
      AND: [
        { OR: [{ validFrom: null }, { validFrom: { lte: now } }] },
        { OR: [{ validUntil: null }, { validUntil: { gte: now } }] },
        { OR: [{ publications: { none: {} } }, { publications: { some: { id: publicationId } } }] },
      ],
    },
    orderBy: { discountPercent: 'desc' },
  })
  return agreements.find(a => a.emailDomains.some(d => {
    const want = d.toLowerCase().replace(/^@/, '').trim()
    return domain === want || domain.endsWith(`.${want}`)
  })) ?? null
}

export async function apcProcessor(job: Job) {
  const d = ApcInvoiceJobSchema.parse(job.data)

  const sub = await prisma.submission.findUniqueOrThrow({
    where: { id: d.submissionId },
    include: { author: true, publication: true },
  })

  const listCents = sub.publication.apcAmountCents
  if (!listCents || listCents <= 0) {
    return saveReport(d.submissionId, {
      status: 'skipped',
      reason: 'No APC configured for this publication',
    })
  }
  // Finance waived it (before or after acceptance): never invoice.
  if (sub.apcWaivedAt) {
    return saveReport(d.submissionId, {
      status: 'waived', reason: sub.apcWaiverReason ?? 'APC waived', amountCents: 0, listAmountCents: listCents,
      currency: sub.publication.apcCurrency,
    })
  }
  // Institutional agreement for the corresponding author's email domain.
  const agreement = await matchingAgreement(sub.tenantId, sub.publicationId, sub.author.email)
  const amountCents = agreement ? Math.round(listCents * (100 - agreement.discountPercent) / 100) : listCents
  const discount = agreement
    ? { agreementId: agreement.id, agreementName: agreement.name, discountPercent: agreement.discountPercent, listAmountCents: listCents }
    : {}
  if (amountCents <= 0) {
    return saveReport(d.submissionId, {
      status: 'covered', reason: `Covered by ${agreement!.name}`, amountCents: 0, currency: sub.publication.apcCurrency, ...discount,
    })
  }
  // Adapter layer (X3): Stripe's test mode (sandbox), the real one, or the
  // local mock; off on a live site without keys.
  const tenant = await prisma.tenant.findUnique({ where: { id: sub.tenantId }, select: { slug: true } })
  const configured = missingCredentials('payments').length === 0
  const mode = adapterMode('payments', { tenantSlug: tenant?.slug, configured })
  if (mode === 'off') {
    return saveReport(d.submissionId, {
      status: 'skipped',
      reason: 'Stripe not configured (STRIPE_SECRET_KEY missing)',
    })
  }
  const description = `Article Processing Charge — "${sub.title}" (${sub.publication.title})`
    + (agreement ? ` — ${agreement.discountPercent}% discount: ${agreement.name}` : '')

  type Sent = { invoiceId: string; customerId: string; hostedInvoiceUrl: string | null }
  const viaStripe = async (ctx: { mode: AdapterMode }): Promise<Sent> => {
    const problem = stripeKeyProblem(process.env.STRIPE_SECRET_KEY, ctx.mode)
    if (problem) throw new Error(problem)
    const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!)
    // Authors don't carry their own Stripe customer id (Tenant already uses
    // one for the org's PubFlow subscription — reusing it here would mix an
    // organization's subscription billing with an individual author's APC).
    // Find-or-create by email instead.
    const existing = await stripe.customers.list({ email: sub.author.email, limit: 1 })
    const customer = existing.data[0] ?? await stripe.customers.create({
      email: sub.author.email,
      name: `${sub.author.firstName ?? ''} ${sub.author.lastName ?? ''}`.trim() || undefined,
      metadata: { pubflowUserId: sub.author.id, pubflowTenantId: sub.tenantId },
    })

    await stripe.invoiceItems.create({
      customer: customer.id,
      amount: amountCents,
      currency: sub.publication.apcCurrency,
      description,
    })

    const draft = await stripe.invoices.create({
      customer: customer.id,
      collection_method: 'send_invoice',
      days_until_due: 30,
      auto_advance: false, // we finalize/send explicitly below, deterministically
      metadata: { submissionId: sub.id, tenantId: sub.tenantId },
    })
    await stripe.invoices.finalizeInvoice(draft.id)
    const sent = await stripe.invoices.sendInvoice(draft.id)
    return { invoiceId: sent.id, customerId: customer.id, hostedInvoiceUrl: sent.hosted_invoice_url ?? null }
  }

  // Never retried here: a second attempt could send the author two invoices.
  const r = await runIntegration(prisma, {
    service: 'payments', operation: 'apcInvoice', tenantId: sub.tenantId,
    subject: { type: 'submission', id: sub.id }, adapter: { tenantSlug: tenant?.slug, configured },
    request: { amountCents, currency: sub.publication.apcCurrency }, retries: 0,
    ref: s => s.invoiceId,
  }, {
    mock: () => paymentsMock.sendInvoice({
      email: sub.author.email, amountCents, currency: sub.publication.apcCurrency, description,
      metadata: { submissionId: sub.id, tenantId: sub.tenantId },
    }),
    sandbox: viaStripe,
    live: viaStripe,
  })

  try {
    if (!r.ok) throw new Error(r.mode === 'off' ? 'off' : r.error)
    const report = await saveReport(d.submissionId, {
      status: 'invoiced',
      ...(r.mode === 'live' ? {} : { mode: r.mode }),
      ...(r.mode === 'mock' ? { reason: 'Mock invoice: nothing was sent to the author' } : {}),
      stripeInvoiceId: r.result.invoiceId,
      stripeCustomerId: r.result.customerId,
      hostedInvoiceUrl: r.result.hostedInvoiceUrl,
      amountCents,
      currency: sub.publication.apcCurrency,
      ...discount,
      invoicedAt: new Date().toISOString(),
    })

    await prisma.workflowLog.create({
      data: {
        submissionId: d.submissionId,
        toStatus: sub.status,
        performedBy: 'SYSTEM',
        note: `APC invoice ${r.mode === 'mock' ? 'created (mock, not sent)' : 'sent'} (${(amountCents / 100).toFixed(2)} ${sub.publication.apcCurrency.toUpperCase()})`,
        metadata: report as Prisma.InputJsonValue,
      },
    })

    return report
  } catch (err) {
    return saveReport(d.submissionId, { status: 'error', error: String(err) })
  }
}
