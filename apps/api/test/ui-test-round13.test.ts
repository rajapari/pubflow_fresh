// UI test round 13 (2026-12-24): DEF-24. The edit page's Save Changes dropped
// the licence, copyright agreement and statements; it now saves them through
// submission.updateCompliance, which this checks the way the page calls it.
import { randomUUID } from 'node:crypto'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { prisma } from '../src/lib/prisma.js'
import { makeCaller, registerTestFileForCleanup } from './caller.js'
import { createProofFixture, type ApiFixture } from './fixtures.js'

let fx: ApiFixture
const teardownSharedConnections = registerTestFileForCleanup()

beforeAll(async () => { fx = await createProofFixture('round13') })
afterAll(async () => {
  await fx.cleanup()
  await teardownSharedConnections()
})

describe('DEF-24: the author saves the licence and statements on a draft', () => {
  it('saves them, keeps the date first agreed, and an emptied statement is removed', async () => {
    const sub = await prisma.submission.create({
      data: { tenantId: fx.tenantId, publicationId: fx.publicationId, authorId: fx.authorId, title: `Round 13 ${randomUUID().slice(0, 6)}`, status: 'DRAFT' },
    })
    const author = makeCaller({ id: fx.authorId, tenantId: fx.tenantId, role: 'AUTHOR' })
    const page = (over: Record<string, unknown> = {}) => ({
      id: sub.id, licenseType: 'CC_BY' as const, agreeToCopyright: true,
      ethicsStatement: 'Approved by the Demo University ethics board (ref 2026-14).', trialRegistrationNumber: '',
      fundingStatement: 'No external funding.', coiStatement: 'None declared.', dataAvailabilityStatement: 'Data on request.', ...over,
    })
    await author.submission.updateCompliance(page())
    const first = await prisma.submission.findUniqueOrThrow({ where: { id: sub.id } })
    expect(first.licenseType).toBe('CC_BY')
    expect(first.copyrightAgreedAt).not.toBeNull()
    expect(first.ethicsStatement).toMatch(/ethics board/)

    await new Promise(r => setTimeout(r, 20))
    await author.submission.updateCompliance(page({ fundingStatement: '' }))
    const second = await prisma.submission.findUniqueOrThrow({ where: { id: sub.id } })
    expect(second.copyrightAgreedAt!.getTime()).toBe(first.copyrightAgreedAt!.getTime())
    expect(second.fundingStatement ?? '').toBe('')
    expect(second.coiStatement).toBe('None declared.')

    await author.submission.updateCompliance(page({ agreeToCopyright: false }))
    expect((await prisma.submission.findUniqueOrThrow({ where: { id: sub.id } })).copyrightAgreedAt).toBeNull()
  })
})
