// APC (Article Processing Charge) invoicing bot: skip paths and the happy
// path against a mocked Stripe SDK. The Stripe Node SDK uses its own HTTP
// client, not global fetch, so this needs vi.mock('stripe', ...) rather
// than the fetch-stubbing pattern used for the Anthropic/Copyleaks clients.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import type { Job } from 'bullmq'
import { prisma } from '../src/lib/prisma.js'
import { createFixture, type Fixture } from './helpers.js'

const stripeMocks = vi.hoisted(() => ({
  customersList:      vi.fn(),
  customersCreate:    vi.fn(),
  invoiceItemsCreate: vi.fn(),
  invoicesCreate:     vi.fn(),
  invoicesFinalize:   vi.fn(),
  invoicesSend:       vi.fn(),
}))

// vi.mock calls are hoisted above every import in this file (including the
// static apcProcessor import below), so apc.ts's `new Stripe(...)` picks up
// this mock instead of the real SDK.
vi.mock('stripe', () => ({
  // `new Stripe(...)` requires a real constructor — an arrow function can't
  // be called with `new`. A plain function returning an object works: JS
  // constructor semantics use the returned object in place of `this`.
  default: vi.fn().mockImplementation(function StripeMock() {
    return {
      customers:    { list: stripeMocks.customersList, create: stripeMocks.customersCreate },
      invoiceItems: { create: stripeMocks.invoiceItemsCreate },
      invoices: {
        create:          stripeMocks.invoicesCreate,
        finalizeInvoice: stripeMocks.invoicesFinalize,
        sendInvoice:     stripeMocks.invoicesSend,
      },
    }
  }),
}))

import { apcProcessor, matchingAgreement } from '../src/processors/apc.js'

let fx: Fixture
const STRIPE_KEY_BACKUP = process.env.STRIPE_SECRET_KEY

beforeAll(async () => { fx = await createFixture('apc') })
afterAll(async () => {
  await fx.cleanup()
  if (STRIPE_KEY_BACKUP === undefined) delete process.env.STRIPE_SECRET_KEY
  else process.env.STRIPE_SECRET_KEY = STRIPE_KEY_BACKUP
})

const run = () => apcProcessor({ data: { type: 'APC_INVOICE', submissionId: fx.submissionId } } as Job)

describe('APC invoicing bot', () => {
  it('skips when the publication has no APC configured', async () => {
    process.env.STRIPE_SECRET_KEY = 'sk_test_stub'
    await prisma.publication.update({ where: { id: fx.publicationId }, data: { apcAmountCents: null } })

    const report = await run()
    expect(report).toMatchObject({ status: 'skipped' })
    expect(String((report as { reason: string }).reason)).toMatch(/No APC configured/)
    expect(stripeMocks.customersList).not.toHaveBeenCalled()
  })

  it('skips on a live site when Stripe is not configured, even with an APC amount set', async () => {
    delete process.env.STRIPE_SECRET_KEY
    await prisma.publication.update({ where: { id: fx.publicationId }, data: { apcAmountCents: 150000 } })

    vi.stubEnv('NODE_ENV', 'production')
    try {
      const report = await run()
      expect(report).toMatchObject({ status: 'skipped' })
      expect(String((report as { reason: string }).reason)).toMatch(/Stripe not configured/)
    } finally { vi.unstubAllEnvs() }
  })

  it('in development without keys, makes a mock invoice that is marked as such and sends nothing', async () => {
    delete process.env.STRIPE_SECRET_KEY
    const report = await run() as Record<string, unknown>
    expect(report).toMatchObject({ status: 'invoiced', mode: 'mock', stripeInvoiceId: expect.stringMatching(/^in_mock_/), amountCents: 150000 })
    expect(stripeMocks.customersList).not.toHaveBeenCalled()
    const call = await prisma.integrationCall.findFirst({ where: { submissionId: fx.submissionId, service: 'payments' } })
    expect(call).toMatchObject({ mode: 'mock', status: 'SUCCEEDED', operation: 'apcInvoice' })
  })

  it('refuses a live Stripe key while set to the test system', async () => {
    process.env.STRIPE_SECRET_KEY = 'sk_live_wrong'
    const report = await run() as Record<string, unknown>
    expect(report).toMatchObject({ status: 'error', error: expect.stringMatching(/not a test key/) })
    expect(stripeMocks.customersList).not.toHaveBeenCalled()
  })

  it('creates a customer, invoice item, and sends the invoice on the happy path', async () => {
    process.env.STRIPE_SECRET_KEY = 'sk_test_stub'
    await prisma.publication.update({
      where: { id: fx.publicationId }, data: { apcAmountCents: 150000, apcCurrency: 'usd' },
    })

    stripeMocks.customersList.mockResolvedValueOnce({ data: [] })
    stripeMocks.customersCreate.mockResolvedValueOnce({ id: 'cus_123' })
    stripeMocks.invoiceItemsCreate.mockResolvedValueOnce({ id: 'ii_123' })
    stripeMocks.invoicesCreate.mockResolvedValueOnce({ id: 'in_123' })
    stripeMocks.invoicesFinalize.mockResolvedValueOnce({ id: 'in_123' })
    stripeMocks.invoicesSend.mockResolvedValueOnce({
      id: 'in_123', hosted_invoice_url: 'https://invoice.stripe.com/i/xyz',
    })

    const report = await run() as Record<string, unknown>
    expect(report).toMatchObject({
      status: 'invoiced',
      stripeInvoiceId: 'in_123',
      stripeCustomerId: 'cus_123',
      hostedInvoiceUrl: 'https://invoice.stripe.com/i/xyz',
      amountCents: 150000,
      currency: 'usd',
    })

    expect(stripeMocks.customersCreate).toHaveBeenCalledWith(
      expect.objectContaining({ email: expect.stringContaining('author-') }),
    )
    expect(stripeMocks.invoiceItemsCreate).toHaveBeenCalledWith(
      expect.objectContaining({ customer: 'cus_123', amount: 150000, currency: 'usd' }),
    )
    expect(stripeMocks.invoicesCreate).toHaveBeenCalledWith(
      expect.objectContaining({ customer: 'cus_123', collection_method: 'send_invoice' }),
    )

    const sub = await prisma.submission.findUniqueOrThrow({ where: { id: fx.submissionId } })
    expect((sub.apcReport as { status: string }).status).toBe('invoiced')

    const log = await prisma.workflowLog.findFirst({
      where: { submissionId: fx.submissionId, note: { contains: 'APC invoice sent' } },
    })
    expect(log).toBeTruthy()
  })

  it('reuses an existing Stripe customer instead of creating a duplicate', async () => {
    process.env.STRIPE_SECRET_KEY = 'sk_test_stub'
    await prisma.publication.update({ where: { id: fx.publicationId }, data: { apcAmountCents: 5000 } })

    stripeMocks.customersList.mockResolvedValueOnce({ data: [{ id: 'cus_existing' }] })
    stripeMocks.customersCreate.mockClear()
    stripeMocks.invoiceItemsCreate.mockResolvedValueOnce({ id: 'ii_456' })
    stripeMocks.invoicesCreate.mockResolvedValueOnce({ id: 'in_456' })
    stripeMocks.invoicesFinalize.mockResolvedValueOnce({ id: 'in_456' })
    stripeMocks.invoicesSend.mockResolvedValueOnce({ id: 'in_456', hosted_invoice_url: null })

    const report = await run() as Record<string, unknown>
    expect(report.stripeCustomerId).toBe('cus_existing')
    expect(stripeMocks.customersCreate).not.toHaveBeenCalled()
  })

  it('records an error report when Stripe throws', async () => {
    process.env.STRIPE_SECRET_KEY = 'sk_test_stub'
    await prisma.publication.update({ where: { id: fx.publicationId }, data: { apcAmountCents: 5000 } })

    stripeMocks.customersList.mockRejectedValueOnce(new Error('stripe unavailable'))

    const report = await run()
    expect(report).toMatchObject({ status: 'error' })
    expect(String((report as { error: string }).error)).toMatch(/stripe unavailable/)
  })
})

// Finance (2026-12-09): waivers and institutional agreements are applied
// when the invoice is raised. The fixture author's email is @test.local.
describe('APC waivers and institutional agreements', () => {
  const agreement = (data: { name: string; emailDomains: string[]; discountPercent: number; validUntil?: Date; publicationIds?: string[] }) =>
    prisma.institutionalAgreement.create({
      data: {
        tenantId: fx.tenantId, name: data.name, emailDomains: data.emailDomains,
        discountPercent: data.discountPercent, validUntil: data.validUntil ?? null,
        publications: { connect: (data.publicationIds ?? []).map(id => ({ id })) },
      },
    })
  const clearAgreements = () => prisma.institutionalAgreement.deleteMany({ where: { tenantId: fx.tenantId } })

  it('a waived APC is never invoiced', async () => {
    process.env.STRIPE_SECRET_KEY = 'sk_test_stub'
    await prisma.publication.update({ where: { id: fx.publicationId }, data: { apcAmountCents: 150000 } })
    await prisma.submission.update({ where: { id: fx.submissionId }, data: { apcWaivedAt: new Date(), apcWaiverReason: 'Hardship' } })
    stripeMocks.customersList.mockClear()

    const report = await run()
    expect(report).toMatchObject({ status: 'waived', reason: 'Hardship', amountCents: 0, listAmountCents: 150000 })
    expect(stripeMocks.customersList).not.toHaveBeenCalled()
    await prisma.submission.update({ where: { id: fx.submissionId }, data: { apcWaivedAt: null, apcWaiverReason: null } })
  })

  it('matches the email domain and parent domains, best discount first, skipping expired or other-journal deals', async () => {
    await clearAgreements()
    await agreement({ name: 'Expired', emailDomains: ['test.local'], discountPercent: 90, validUntil: new Date('2020-01-01') })
    const other = await prisma.publication.create({ data: { tenantId: fx.tenantId, title: `Other ${fx.publicationId}` } })
    await agreement({ name: 'Other journal', emailDomains: ['test.local'], discountPercent: 80, publicationIds: [other.id] })
    await agreement({ name: 'Small', emailDomains: ['local'], discountPercent: 20 })
    await agreement({ name: 'Big', emailDomains: ['@TEST.local'], discountPercent: 40 })

    expect((await matchingAgreement(fx.tenantId, fx.publicationId, 'a@test.local'))?.name).toBe('Big')
    expect((await matchingAgreement(fx.tenantId, fx.publicationId, 'a@sub.test.local'))?.name).toBe('Big')
    expect((await matchingAgreement(fx.tenantId, fx.publicationId, 'a@nottest.local'))?.name).toBe('Small')
    expect(await matchingAgreement(fx.tenantId, fx.publicationId, 'a@example.org')).toBeNull()
    await clearAgreements()
    await prisma.publication.delete({ where: { id: other.id } })
  })

  it('invoices the discounted amount, and a 100% agreement covers it without Stripe', async () => {
    process.env.STRIPE_SECRET_KEY = 'sk_test_stub'
    await prisma.publication.update({ where: { id: fx.publicationId }, data: { apcAmountCents: 200000, apcCurrency: 'usd' } })
    await clearAgreements()
    await agreement({ name: 'Half', emailDomains: ['test.local'], discountPercent: 50 })

    stripeMocks.customersList.mockResolvedValueOnce({ data: [{ id: 'cus_d' }] })
    stripeMocks.invoiceItemsCreate.mockClear()
    stripeMocks.invoiceItemsCreate.mockResolvedValueOnce({ id: 'ii_d' })
    stripeMocks.invoicesCreate.mockResolvedValueOnce({ id: 'in_d' })
    stripeMocks.invoicesFinalize.mockResolvedValueOnce({ id: 'in_d' })
    stripeMocks.invoicesSend.mockResolvedValueOnce({ id: 'in_d', hosted_invoice_url: null })
    const discounted = await run()
    expect(discounted).toMatchObject({ status: 'invoiced', amountCents: 100000, discountPercent: 50, listAmountCents: 200000 })
    expect(stripeMocks.invoiceItemsCreate).toHaveBeenCalledWith(expect.objectContaining({ amount: 100000 }))

    await clearAgreements()
    await agreement({ name: 'Full', emailDomains: ['test.local'], discountPercent: 100 })
    stripeMocks.customersList.mockClear()
    const covered = await run()
    expect(covered).toMatchObject({ status: 'covered', amountCents: 0, agreementName: 'Full' })
    expect(stripeMocks.customersList).not.toHaveBeenCalled()
    await clearAgreements()
  })
})
