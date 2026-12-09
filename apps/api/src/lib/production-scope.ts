// Journal → publisher → organisation resolution for everything a publisher
// sets up: production settings, default style profile, default layout
// template. One place, so the copyedit bot, typesetting and the setup
// screens can never disagree about what applies to a journal.
import { TRPCError } from '@trpc/server'
import type { PrismaClient, LayoutEngine } from '@pubflow/db'
import { mergeProductionSettings } from '@pubflow/types'

/** Exactly one of these identifies where a setting/file/template lives.
 *  Neither set = organisation-wide (only for style profiles/templates). */
export type Scope = { publisherId?: string | null; publicationId?: string | null }

/** Prisma `where` for rows in exactly this scope (both columns pinned —
 *  publisher-level rows also have publicationId NULL, so matching on
 *  publicationId alone would treat them as organisation-wide). */
export function scopeWhere(scope: Scope) {
  if (scope.publicationId) return { publicationId: scope.publicationId, publisherId: null }
  if (scope.publisherId) return { publisherId: scope.publisherId, publicationId: null }
  return { publisherId: null, publicationId: null }
}

/** Rows visible from a journal: its own, its publisher's, organisation-wide. */
export async function journalChain(prisma: PrismaClient, tenantId: string, publicationId: string) {
  const pub = await prisma.publication.findFirst({
    where: { id: publicationId, tenantId },
    select: { id: true, publisherId: true },
  })
  if (!pub) throw new TRPCError({ code: 'NOT_FOUND', message: 'Journal not found' })
  return {
    publisherId: pub.publisherId,
    OR: [
      { publicationId: pub.id },
      ...(pub.publisherId ? [{ publisherId: pub.publisherId, publicationId: null }] : []),
      { publisherId: null, publicationId: null },
    ],
  }
}

const rank = (row: { publicationId: string | null; publisherId: string | null }) =>
  row.publicationId ? 0 : row.publisherId ? 1 : 2

/** Most specific row first (journal, then publisher, then organisation). */
export function mostSpecific<T extends { publicationId: string | null; publisherId: string | null }>(rows: T[]): T | undefined {
  return [...rows].sort((a, b) => rank(a) - rank(b))[0]
}

export async function defaultStyleProfile(prisma: PrismaClient, tenantId: string, publicationId: string) {
  const chain = await journalChain(prisma, tenantId, publicationId)
  const rows = await prisma.styleProfile.findMany({ where: { tenantId, isDefault: true, OR: chain.OR } })
  return mostSpecific(rows) ?? null
}

export async function defaultLayoutTemplate(
  prisma: PrismaClient, tenantId: string, publicationId: string, engine: LayoutEngine,
) {
  const chain = await journalChain(prisma, tenantId, publicationId)
  const rows = await prisma.layoutTemplate.findMany({
    where: { tenantId, isDefault: true, status: 'READY', targetEngine: engine, OR: chain.OR },
  })
  return mostSpecific(rows) ?? null
}

/** Validates that a publisher/journal scope belongs to the tenant. */
export async function assertScope(prisma: PrismaClient, tenantId: string, scope: Scope & { issueId?: string | null }) {
  const set = [scope.publisherId, scope.publicationId, scope.issueId].filter(Boolean).length
  if (set > 1) throw new TRPCError({ code: 'BAD_REQUEST', message: 'Choose a publisher, a journal or an issue, not several' })
  if (scope.publisherId) {
    const p = await prisma.publisher.findFirst({ where: { id: scope.publisherId, tenantId }, select: { id: true } })
    if (!p) throw new TRPCError({ code: 'NOT_FOUND', message: 'Publisher not found' })
  }
  if (scope.publicationId) {
    const p = await prisma.publication.findFirst({ where: { id: scope.publicationId, tenantId }, select: { id: true } })
    if (!p) throw new TRPCError({ code: 'NOT_FOUND', message: 'Journal not found' })
  }
  if (scope.issueId) {
    const i = await prisma.issue.findFirst({ where: { id: scope.issueId, publication: { tenantId } }, select: { id: true } })
    if (!i) throw new TRPCError({ code: 'NOT_FOUND', message: 'Issue not found' })
  }
}

/** Effective production settings for a journal (journal → publisher → defaults). */
export async function journalProductionSettings(prisma: PrismaClient, tenantId: string, publicationId: string) {
  const pub = await prisma.publication.findFirst({
    where: { id: publicationId, tenantId },
    select: {
      productionProfile: { select: { settings: true } },
      publisher: { select: { id: true, name: true, productionProfile: { select: { settings: true } } } },
    },
  })
  if (!pub) throw new TRPCError({ code: 'NOT_FOUND', message: 'Journal not found' })
  return {
    ...mergeProductionSettings(pub.publisher?.productionProfile?.settings, pub.productionProfile?.settings),
    publisher: pub.publisher ? { id: pub.publisher.id, name: pub.publisher.name } : null,
  }
}
