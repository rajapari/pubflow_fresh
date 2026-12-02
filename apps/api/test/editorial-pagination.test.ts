// Regression coverage: the Editorial page's "Incoming" tab (SUBMITTED +
// DESK_REVIEW) fetched one plain page of the 20 most recent submissions
// across every status, then filtered that one page down to the tab's
// statuses client-side. If enough more-recent submissions in OTHER
// statuses existed, the matching ones could sit on a page that was never
// fetched — the tab showed too few results, or "No submissions", while
// more were still waiting. submission.list's new `statuses` filter moves
// the filtering into the WHERE clause, before pagination, so it can't lose
// matches to pagination order regardless of what else is more recent.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { makeCaller, registerTestFileForCleanup } from './caller.js'
import { prisma } from '../src/lib/prisma.js'
import { randomUUID } from 'node:crypto'

const teardownSharedConnections = registerTestFileForCleanup()

describe('submission.list — statuses filter applies before pagination', () => {
  let tenantId: string
  let editor: ReturnType<typeof makeCaller>
  const matchingIds: string[] = []

  beforeAll(async () => {
    const tag = `editorial-pg-${randomUUID().slice(0, 8)}`
    const tenant = await prisma.tenant.create({ data: { name: `T ${tag}`, slug: `t-${tag}` } })
    tenantId = tenant.id
    const author = await prisma.user.create({
      data: { tenantId, keycloakId: `kc-${tag}-author`, email: `author-${tag}@test.local`, role: 'AUTHOR' },
    })
    const editorUser = await prisma.user.create({
      data: { tenantId, keycloakId: `kc-${tag}-editor`, email: `editor-${tag}@test.local`, role: 'SECTION_EDITOR' },
    })
    editor = makeCaller({ id: editorUser.id, tenantId, role: 'SECTION_EDITOR' })
    const publication = await prisma.publication.create({ data: { tenantId, title: `Journal ${tag}` } })

    // Three matching submissions, created FIRST (older) ...
    for (let i = 0; i < 3; i++) {
      const sub = await prisma.submission.create({
        data: {
          tenantId, publicationId: publication.id, authorId: author.id,
          title: `Incoming submission ${i} ${tag} long enough title`, keywords: ['t'],
          status: i % 2 === 0 ? 'SUBMITTED' : 'DESK_REVIEW',
        },
      })
      matchingIds.push(sub.id)
    }
    // ... then 25 noise submissions in an unrelated status, created AFTER —
    // so under the old "paginate first" bug, all 25 would occupy page 1
    // (ordered by createdAt desc) ahead of the 3 matching ones.
    for (let i = 0; i < 25; i++) {
      await prisma.submission.create({
        data: {
          tenantId, publicationId: publication.id, authorId: author.id,
          title: `Noise submission ${i} ${tag} long enough title`, keywords: ['t'],
          status: 'ARTWORK_PROCESSING',
        },
      })
    }
  })
  afterAll(async () => {
    await prisma.submission.deleteMany({ where: { tenantId } })
    await prisma.tenant.deleteMany({ where: { id: tenantId } })
    await teardownSharedConnections()
  })

  it('page 1 of a multi-status filter returns the matching submissions, not whatever is merely recent', async () => {
    const result = await editor.submission.list({ statuses: ['SUBMITTED', 'DESK_REVIEW'], page: 1, limit: 20 })
    expect(result.total).toBe(3)
    expect(result.submissions.map((s) => s.id).sort()).toEqual([...matchingIds].sort())
  })

  it('a single-status request still works as before (status, not statuses)', async () => {
    const result = await editor.submission.list({ status: 'ARTWORK_PROCESSING', page: 1, limit: 50 })
    expect(result.total).toBe(25)
  })
})
