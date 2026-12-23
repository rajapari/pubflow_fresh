// A second demo organisation, so a tester can check that one organisation
// never sees another's journals, papers or people (T-SEC-02).
//
// It has its own publisher, journal, three sign-ins and two papers. Part of
// `pnpm db:seed`; on its own, `pnpm --filter @pubflow/db db:seed:second-org`
// adds it to an existing database without touching anything else (the main
// seed also resets the first organisation's demo passwords).
import { PrismaClient } from '../generated/client/index.js'
import { createKeycloakUser, SEED_PASSWORD } from './seed-keycloak.js'

const TENANT_SLUG = 'second-demo'
const JOURNAL_ID = 'e0000000-0000-0000-0000-000000000001'
const PAPERS = [
  { id: 'e0000000-0000-0000-0000-000000000101', status: 'SUBMITTED', title: 'Second Press: soil carbon under rotational grazing' },
  { id: 'e0000000-0000-0000-0000-000000000102', status: 'COPY_EDITING', title: 'Second Press: pollinator decline in upland meadows' },
] as const
const USERS = [
  { email: 'editor@second-demo.local',     password: 'Editor@Second2025!',     firstName: 'Esme',  lastName: 'Second', role: 'EDITOR_IN_CHIEF' },
  { email: 'production@second-demo.local', password: 'Production@Second2025!', firstName: 'Piers', lastName: 'Second', role: 'PRODUCTION_EDITOR' },
  { email: 'author@second-demo.local',     password: 'Author@Second2025!',     firstName: 'Aled',  lastName: 'Second', role: 'AUTHOR' },
] as const

/** Returns the sign-in lines to print. */
export async function seedSecondOrg(prisma: PrismaClient): Promise<string[]> {
  const tenant = await prisma.tenant.upsert({
    where: { slug: TENANT_SLUG },
    update: {},
    create: {
      name: 'Second Demo Press', slug: TENANT_SLUG, plan: 'PROFESSIONAL',
      settings: { create: { primaryColor: '#7A3E9D', defaultCitationStyle: 'apa', enablePeerReview: true } },
    },
  })
  const publisher = await prisma.publisher.upsert({
    where: { tenantId_name: { tenantId: tenant.id, name: 'Second Demo Press' } },
    update: {},
    create: { tenantId: tenant.id, name: 'Second Demo Press' },
  })
  await prisma.publication.upsert({
    where: { id: JOURNAL_ID },
    update: {},
    create: {
      id: JOURNAL_ID, tenantId: tenant.id, publisherId: publisher.id, title: 'Second Demo Journal of Ecology', type: 'JOURNAL',
      issn: '0000-0001', description: 'The second demo organisation’s journal, for checking that organisations stay apart.',
    },
  })
  console.info(`✅ Second organisation: ${tenant.name}`)

  const ids: Record<string, string> = {}
  const lines: string[] = []
  for (const u of USERS) {
    const keycloakId = await createKeycloakUser(u.email, u.firstName, u.lastName, u.password)
    if (!keycloakId) continue
    const data = { tenantId: tenant.id, email: u.email, firstName: u.firstName, lastName: u.lastName, role: u.role, status: 'ACTIVE' as const }
    const existing = await prisma.user.findUnique({ where: { keycloakId } })
    const row = existing
      ? await prisma.user.update({ where: { id: existing.id }, data })
      : await prisma.user.create({ data: { ...data, keycloakId } })
    ids[u.role] = row.id
    lines.push(`${u.role.padEnd(8)}→ ${u.email}  /  ${SEED_PASSWORD ? '(SEED_PASSWORD)' : u.password}`)
  }

  const authorId = ids['AUTHOR']
  if (authorId) {
    for (const p of PAPERS) {
      await prisma.submission.upsert({
        where: { id: p.id },
        update: {},
        create: {
          id: p.id, tenantId: tenant.id, publicationId: JOURNAL_ID, authorId, status: p.status, submittedAt: new Date(),
          title: p.title, abstract: 'Seeded paper in the second demo organisation.', keywords: ['ecology'],
        },
      })
    }
    console.info('✅ Second organisation: 2 papers')
  }
  return lines
}

// Run on its own.
if (/seed-second-org\.[cm]?[jt]s$/.test(process.argv[1] ?? '')) {
  const prisma = new PrismaClient()
  seedSecondOrg(prisma)
    .then(lines => { for (const l of lines) console.info(`  ${l}`) })
    .catch(e => { console.error('❌ Seeding the second organisation failed:', e); process.exitCode = 1 })
    .finally(() => prisma.$disconnect())
}
