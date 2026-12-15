// Structure import (X4): a publisher's metadata files become a journal's
// issues and articles, or a book list's books, volumes, chapters and
// entries, each in its workflow at the stage the publisher chooses.
// Preview first (nothing is saved), then apply; applying the same file
// again updates what it created instead of duplicating it.
import { z } from 'zod'
import { TRPCError } from '@trpc/server'
import { router, importProcedure } from '../trpc/procedures.js'
import {
  IMPORT_SOURCES, IMPORT_SOURCE_LABELS, ImportMappingSchema, ImportStructureSchema, EXAMPLE_IMPORT_MAPPING,
  startableWorkflows, stageOf, workflowFor,
  type ImportContributor, type ImportItem, type ImportMapping, type ImportStructure, type SubmissionStatus,
} from '@pubflow/types'
import type { PrismaClient } from '@pubflow/db'
import { readStructure } from '../lib/structure-import.js'
import { inviteAccount } from '../lib/invite.js'

const MAX_FILE = 10 * 1024 * 1024
const MAX_TOTAL = 40 * 1024 * 1024
const PUB_TYPES = ['JOURNAL', 'BOOK', 'BOOK_SERIES', 'PROCEEDINGS'] as const
type PubType = typeof PUB_TYPES[number]
const isBookType = (t: string) => t === 'BOOK' || t === 'BOOK_SERIES'

const FilesSchema = z.array(z.object({
  name: z.string().min(1).max(300),
  content: z.string().max(MAX_FILE, 'Each file can be at most 10 MB'),
})).min(1, 'Choose at least one file').max(200)

const walk = (items: ImportItem[], fn: (it: ImportItem, parent: ImportItem | null) => void, parent: ImportItem | null = null) => {
  for (const it of items) { fn(it, parent); walk(it.children, fn, it) }
}

/** What would stop the structure being created in a publication of this type. */
export function structureProblems(s: ImportStructure, pubType: PubType): string[] {
  const p: string[] = []
  const startable = new Set<string>([
    ...startableWorkflows(pubType).map(w => w.key),
    ...(isBookType(pubType) ? [] : ['special-issue-article']),
  ])
  if (isBookType(pubType) && s.issues.length) p.push('Books are not published in issues; the issues in this file would be left out.')
  const issueRefs = new Set(s.issues.map(i => i.ref))
  walk(s.items, (it, parent) => {
    const def = workflowFor(it.workflowKey)
    const name = `"${it.title.slice(0, 80)}"`
    if (!parent && !startable.has(it.workflowKey)) p.push(`${name}: a ${def.name.toLowerCase()} can't be started in a ${pubType === 'JOURNAL' ? 'journal' : 'book list'}.`)
    if (parent) {
      const parts = workflowFor(parent.workflowKey).children
      if (!parts) p.push(`${name}: "${parent.title.slice(0, 80)}" (${workflowFor(parent.workflowKey).name}) doesn't hold parts.`)
      else if (!(parts.workflows as readonly string[]).includes(it.workflowKey)) p.push(`${name}: ${/^[aeiou]/.test(parts.noun) ? 'an' : 'a'} ${parts.noun} here follows one of: ${parts.workflows.map(k => workflowFor(k).name).join(', ')}.`)
    }
    if (!stageOf(def, it.status)) p.push(`${name}: ${it.status} is not a stage of the ${def.name.toLowerCase()} workflow.`)
    if (it.issueRef && !issueRefs.has(it.issueRef)) p.push(`${name}: its issue ${it.issueRef} is not in the file.`)
    if (!it.contributors.length && it.status !== 'PUBLISHED') p.push(`${name}: no contributors; it will be held by you until an author is added.`)
  })
  return p
}
// Only these stop an import; the rest are things to know.
const blocking = (problem: string) => !/will be held by you|would be left out/.test(problem)

/** Find what already exists: submissions this import made before, and the
 *  accounts of contributors (by email, then ORCID). */
async function annotate(prisma: PrismaClient, tenantId: string, s: ImportStructure, apply: boolean): Promise<void> {
  const refs: string[] = []
  const emails = new Set<string>(), orcids = new Set<string>()
  walk(s.items, it => {
    refs.push(it.ref)
    for (const c of it.contributors) { if (c.email) emails.add(c.email.toLowerCase()); if (c.orcid) orcids.add(c.orcid) }
  })
  const existing = new Map((await prisma.submission.findMany({
    where: { tenantId, importRef: { in: refs } }, select: { id: true, importRef: true },
  })).map(e => [e.importRef!, e.id]))
  const users = await prisma.user.findMany({
    where: { tenantId, OR: [...[...emails].map(e => ({ email: { equals: e, mode: 'insensitive' as const } })), { orcid: { in: [...orcids] } }] },
    select: { id: true, email: true, orcid: true },
  })
  const byEmail = new Map(users.map(u => [u.email.toLowerCase(), u.id]))
  const byOrcid = new Map(users.filter(u => u.orcid).map(u => [u.orcid!, u.id]))
  walk(s.items, it => {
    const id = existing.get(it.ref)
    if (id) it.existingId = id; else delete it.existingId
    it.contributors = it.contributors.map((c): ImportContributor => {
      const userId = (c.email && byEmail.get(c.email.toLowerCase())) || (c.orcid && byOrcid.get(c.orcid)) || undefined
      if (userId) return { ...c, account: 'match', userId }
      const { userId: _drop, ...rest } = c
      // On apply the publisher's choice stands (but only an email can be
      // invited); in the preview, suggest inviting the lead of unpublished work.
      if (apply) return { ...rest, account: c.account === 'invite' && c.email ? 'invite' : 'none' }
      return { ...rest, account: c.lead && c.email && it.status !== 'PUBLISHED' ? 'invite' : 'none' }
    })
  })
}

type PreviewResult = {
  structure: ImportStructure
  problems: string[]
  blocking: number
  counts: { items: number; create: number; update: number; issues: number; invites: number }
}

function counts(s: ImportStructure): PreviewResult['counts'] {
  let items = 0, update = 0, invites = 0
  walk(s.items, it => { items++; if (it.existingId) update++; invites += it.contributors.filter(c => c.account === 'invite').length })
  return { items, create: items - update, update, issues: s.issues.length, invites }
}

async function targetType(prisma: PrismaClient, tenantId: string, publicationId?: string, fallback?: PubType): Promise<{ type: PubType; title?: string } | null> {
  if (!publicationId) return fallback ? { type: fallback } : null
  const pub = await prisma.publication.findFirst({ where: { id: publicationId, tenantId }, select: { type: true, title: true } })
  if (!pub) throw new TRPCError({ code: 'NOT_FOUND', message: 'Publication not found' })
  return { type: pub.type as PubType, title: pub.title }
}

export const structureImportRouter = router({
  formats: importProcedure.query(() => ({
    sources: IMPORT_SOURCES.map(key => ({ key, label: IMPORT_SOURCE_LABELS[key] })),
    exampleMapping: EXAMPLE_IMPORT_MAPPING,
  })),

  // ── Field mappings for a publisher's own XML ──
  mappings: importProcedure.query(async ({ ctx }): Promise<Array<{ id: string; name: string; mapping: ImportMapping }>> => {
    const rows = await ctx.prisma.importMapping.findMany({ where: { tenantId: ctx.user.tenantId }, orderBy: { name: 'asc' } })
    return rows.map(r => ({ id: r.id, name: r.name, mapping: r.mapping as unknown as ImportMapping }))
  }),
  saveMapping: importProcedure
    .input(z.object({ name: z.string().trim().min(1).max(100), mapping: ImportMappingSchema }))
    .mutation(async ({ ctx, input }) => {
      const row = await ctx.prisma.importMapping.upsert({
        where: { tenantId_name: { tenantId: ctx.user.tenantId, name: input.name } },
        create: { tenantId: ctx.user.tenantId, name: input.name, mapping: input.mapping as object },
        update: { mapping: input.mapping as object },
      })
      return { id: row.id }
    }),
  removeMapping: importProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      await ctx.prisma.importMapping.deleteMany({ where: { id: input.id, tenantId: ctx.user.tenantId } })
      return { ok: true }
    }),

  /** Read the files and show what would be created. Saves nothing. */
  preview: importProcedure
    .input(z.object({
      files: FilesSchema,
      publicationId: z.string().uuid().optional(),
      // For a new publication: what kind it will be.
      publicationType: z.enum(PUB_TYPES).optional(),
      source: z.enum(IMPORT_SOURCES).optional(),
      mappingId: z.string().uuid().optional(),
      mapping: ImportMappingSchema.optional(),
    }))
    .mutation(async ({ ctx, input }): Promise<PreviewResult> => {
      const { prisma, user } = ctx
      if (input.files.reduce((n, f) => n + f.content.length, 0) > MAX_TOTAL)
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'The files add up to more than 40 MB; import them in smaller batches.' })
      let mapping = input.mapping
      if (input.mappingId) {
        const row = await prisma.importMapping.findFirst({ where: { id: input.mappingId, tenantId: user.tenantId } })
        if (!row) throw new TRPCError({ code: 'NOT_FOUND', message: 'Mapping not found' })
        mapping = ImportMappingSchema.parse(row.mapping)
      }
      if (input.source === 'custom' && !mapping) throw new TRPCError({ code: 'BAD_REQUEST', message: 'Choose or write a field mapping for your own XML.' })
      const target = await targetType(prisma, user.tenantId, input.publicationId, input.publicationType)
      const structure = readStructure(input.files, {
        source: input.source, mapping: input.source === 'custom' || (!input.source && mapping) ? mapping : undefined,
        publicationType: target?.type ?? 'JOURNAL',
      })
      const type = target?.type ?? structure.publication.type
      structure.publication.type = type
      if (target?.title) structure.publication.title = target.title
      await annotate(prisma, user.tenantId, structure, false)
      const problems = structureProblems(structure, type)
      return { structure, problems, blocking: problems.filter(blocking).length, counts: counts(structure) }
    }),

  /** Create (or update) what the corrected preview shows. */
  commit: importProcedure
    .input(z.object({
      publicationId: z.string().uuid().optional(),
      newPublication: z.object({
        title: z.string().trim().min(2).max(500),
        type: z.enum(PUB_TYPES),
        issn: z.string().max(40).optional(),
        isbn: z.string().max(40).optional(),
        publisherId: z.string().uuid().optional(),
      }).optional(),
      structure: ImportStructureSchema,
    }))
    .mutation(async ({ ctx, input }): Promise<{ publicationId: string; created: number; updated: number; invited: number; issues: number; warnings: string[] }> => {
      const { prisma, queues, user } = ctx
      if (!input.publicationId === !input.newPublication)
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Choose a publication to import into, or describe a new one.' })
      const s = input.structure
      const type = input.publicationId
        ? (await targetType(prisma, user.tenantId, input.publicationId))!.type
        : input.newPublication!.type
      const problems = structureProblems(s, type).filter(blocking)
      if (problems.length)
        throw new TRPCError({ code: 'BAD_REQUEST', message: `Fix these first: ${problems.slice(0, 5).join(' ')}${problems.length > 5 ? ` (and ${problems.length - 5} more)` : ''}` })
      if (input.newPublication?.publisherId) {
        const pubr = await prisma.publisher.findFirst({ where: { id: input.newPublication.publisherId, tenantId: user.tenantId } })
        if (!pubr) throw new TRPCError({ code: 'NOT_FOUND', message: 'Publisher not found' })
      }
      // A publisher manager (X5) creates publications only in a publisher
      // they manage; existing ones are already limited by the scoped client.
      if (user.role === 'PUBLISHER_MANAGER' && input.newPublication) {
        const managed = await prisma.roleAssignment.findFirst({
          where: { userId: user.id, tenantId: user.tenantId, publisherId: input.newPublication.publisherId ?? '__none__' },
        })
        if (!managed) throw new TRPCError({ code: 'FORBIDDEN', message: 'Choose one of the publishers you manage for the new publication.' })
      }
      // The client's view of accounts and existing items is re-checked here.
      await annotate(prisma, user.tenantId, s, true)
      const warnings: string[] = []

      // Invitations first: they reach outside (Keycloak, email). One per person.
      const invitedIds = new Map<string, string>()
      for (const c of (() => { const all: ImportContributor[] = []; walk(s.items, it => all.push(...it.contributors.filter(x => x.account === 'invite' && x.email))); return all })()) {
        const email = c.email!.toLowerCase()
        if (invitedIds.has(email)) continue
        const [first, ...rest] = c.name.split(' ')
        try {
          const u = await inviteAccount(prisma, queues, user.tenantId, {
            email, role: 'AUTHOR', firstName: rest.length ? first : c.name, lastName: rest.join(' ') || null,
            affiliation: c.affiliation, orcid: c.orcid ?? null,
          })
          invitedIds.set(email, u.id)
        } catch (err) {
          warnings.push(`Could not invite ${email}: ${err instanceof Error ? err.message : 'unknown error'}. They are listed as a contributor only.`)
        }
      }
      const accountOf = (c: ImportContributor) => c.userId ?? (c.email ? invitedIds.get(c.email.toLowerCase()) : undefined)

      // DOIs belong to one submission per organisation.
      const dois: string[] = []
      walk(s.items, it => { if (it.doi) dois.push(it.doi) })
      const takenDoi = new Map((await prisma.submission.findMany({
        where: { tenantId: user.tenantId, doi: { in: dois } }, select: { id: true, doi: true },
      })).map(r => [r.doi!, r.id]))

      const result = await prisma.$transaction(async (tx) => {
        const publicationId = input.publicationId ?? (await tx.publication.create({
          data: {
            tenantId: user.tenantId, title: input.newPublication!.title, type: input.newPublication!.type,
            issn: input.newPublication!.issn ?? s.publication.issn ?? null, isbn: input.newPublication!.isbn ?? s.publication.isbn ?? null,
            publisherId: input.newPublication!.publisherId ?? null,
          },
        })).id

        // Issues: the same volume, number and year is the same issue.
        const issueIds = new Map<string, string>()
        if (!isBookType(type)) {
          for (const i of s.issues) {
            const found = await tx.issue.findFirst({ where: { publicationId, volume: i.volume ?? null, number: i.number ?? null, year: i.year } })
            const data = { title: i.title ?? null, isSpecial: i.isSpecial, publishedAt: i.publishedAt ? new Date(i.publishedAt) : null }
            const row = found
              ? await tx.issue.update({ where: { id: found.id }, data: { title: i.title ?? found.title, isSpecial: i.isSpecial || found.isSpecial, publishedAt: found.publishedAt ?? data.publishedAt } })
              : await tx.issue.create({ data: { publicationId, volume: i.volume ?? null, number: i.number ?? null, year: i.year, ...data } })
            issueIds.set(i.ref, row.id)
          }
        }

        let created = 0, updated = 0
        const save = async (it: ImportItem, parentId: string | null): Promise<void> => {
          const lead = it.contributors.find(c => c.lead && accountOf(c)) ?? it.contributors.find(c => accountOf(c) && (c.role === 'author' || c.role === 'editor'))
          const holder = (lead && accountOf(lead)) ?? user.id
          const coAuthors = it.contributors
            .filter(c => c !== lead)
            .map(c => ({ name: c.name, email: c.email ?? '', affiliation: c.affiliation, orcid: c.orcid, role: c.role }))
          let doi = it.doi ?? null
          if (doi && takenDoi.has(doi) && takenDoi.get(doi) !== it.existingId) {
            warnings.push(`"${it.title.slice(0, 80)}": DOI ${doi} already belongs to another submission; left off.`)
            doi = null
          }
          const meta = { source: s.source, ...it.extra, ...(it.subtitle ? { subtitle: it.subtitle } : {}), ...(it.isbn ? { isbn: it.isbn } : {}), contributors: it.contributors.map(c => ({ name: c.name, role: c.role, orcid: c.orcid ?? null })) }
          const shared = {
            title: it.title, abstract: it.abstract ?? null, keywords: it.keywords, coAuthors,
            doi, parentId, importedMetadata: meta as object,
            issueId: it.issueRef ? issueIds.get(it.issueRef) ?? null : null,
            // Reading order inside its issue, or inside its book.
            issueOrder: it.issueRef || parentId ? it.order ?? null : null,
          }
          let id: string
          if (it.existingId) {
            // Metadata only: the stage may have moved on since the last import.
            await tx.submission.update({ where: { id: it.existingId }, data: shared })
            id = it.existingId
            updated++
          } else {
            const status = it.status as SubmissionStatus
            const when = it.publishedAt ? new Date(it.publishedAt) : new Date()
            const row = await tx.submission.create({
              data: {
                ...shared, tenantId: user.tenantId, publicationId, authorId: holder,
                workflowKey: it.workflowKey, status, importRef: it.ref,
                submittedAt: status === 'DRAFT' ? null : when,
                publishedAt: status === 'PUBLISHED' ? when : null,
                workflowLogs: { create: { toStatus: status, performedBy: user.id, note: `Imported from ${s.source.toUpperCase()} metadata` } },
              },
            })
            id = row.id
            created++
          }
          if (doi) takenDoi.set(doi, id)
          for (const child of [...it.children].sort((a, b) => (a.order ?? 0) - (b.order ?? 0))) await save(child, id)
        }
        for (const it of s.items) await save(it, null)
        return { publicationId, created, updated, issues: issueIds.size }
      }, { timeout: 120_000, maxWait: 10_000 })

      return { ...result, invited: invitedIds.size, warnings }
    }),
})
