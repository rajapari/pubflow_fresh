import { z } from 'zod'
import { TRPCError } from '@trpc/server'
import { LICENSE_INFO, copyrightStatement } from '@pubflow/types'
import { router, publicProcedure } from '../trpc/procedures.js'
import { journalProductionSettings } from '../lib/production-scope.js'

// Everything here is unauthenticated. Every query selects its fields
// explicitly: these used to return whole rows, which handed anyone the
// tenant's Crossref/PMC/Lulu credentials and Stripe customer id
// (TenantSettings), and each article's internal screening/similarity/
// rebuttal/APC reports and co-authors' email addresses.

type PublicCoAuthor = { name: string; affiliation: string | null; orcid: string | null }
const publicCoAuthors = (raw: unknown): PublicCoAuthor[] =>
  (Array.isArray(raw) ? raw : []).map((c: Record<string, unknown>) => ({
    name: String(c?.name ?? ''),
    affiliation: typeof c?.affiliation === 'string' && c.affiliation ? c.affiliation : null,
    orcid: typeof c?.orcid === 'string' && c.orcid ? c.orcid : null,
  })).filter(c => c.name)

const imageFiles = { where: { kind: { in: ['LOGO', 'COVER'] as ('LOGO' | 'COVER')[] } }, select: { id: true, kind: true } }

// DEF-19: readers get one file per format, the newest that was made, and
// never one whose validation failed (an older or failed EPUB used to be
// listed next to the good one, and could be downloaded).
const PUBLIC_FORMATS = ['PDF_PRINT', 'PDF_WEB', 'HTML', 'EPUB', 'JATS_XML'] as const
const publicOutputQuery = {
  where:   { status: 'COMPLETED' as const, format: { in: [...PUBLIC_FORMATS] } },
  select:  { id: true, format: true, fileSizeBytes: true, createdAt: true, validationReport: true },
  orderBy: { createdAt: 'desc' as const },
}
function publicOutputs<T extends { id: string; format: string; validationReport: unknown }>(outputs: T[]): Array<Omit<T, 'validationReport'>> {
  const seen = new Set<string>()
  const out: Array<Omit<T, 'validationReport'>> = []
  for (const { validationReport, ...o } of outputs) { // newest first
    if (seen.has(o.format)) continue
    seen.add(o.format)
    const status = (validationReport as { status?: string } | null)?.status
    if (status === 'fail' || status === 'error') continue
    out.push(o)
  }
  return out
}

export const portalRouter = router({
  journal: publicProcedure
    .input(z.object({ tenantSlug: z.string() }))
    .query(async ({ ctx, input }) => {
      const tenant = await ctx.prisma.tenant.findUnique({
        where:  { slug: input.tenantSlug },
        select: {
          id: true, name: true, slug: true,
          settings: { select: { logoUrl: true, primaryColor: true } },
          publications: {
            where:   { status: 'ACTIVE' },
            select: {
              id: true, title: true, type: true, issn: true, isbn: true, description: true,
              _count: { select: { submissions: { where: { status: 'PUBLISHED' } } } },
              setupFiles: imageFiles,
              publisher: { select: { name: true, setupFiles: { where: { kind: 'LOGO' }, select: { id: true } } } },
            },
            orderBy: { title: 'asc' },
          },
        },
      })
      if (!tenant) throw new TRPCError({ code: 'NOT_FOUND' })
      return {
        ...tenant,
        publications: tenant.publications.map(({ setupFiles, publisher, ...p }) => ({
          ...p,
          coverId: setupFiles.find(f => f.kind === 'COVER')?.id ?? null,
          logoId: setupFiles.find(f => f.kind === 'LOGO')?.id ?? publisher?.setupFiles[0]?.id ?? null,
          publisherName: publisher?.name ?? null,
        })),
      }
    }),

  articles: publicProcedure
    .input(z.object({
      tenantSlug:     z.string(),
      publicationId:  z.string().uuid().optional(),
      page:           z.number().min(1).default(1),
      limit:          z.number().min(1).max(50).default(20),
    }))
    .query(async ({ ctx, input }) => {
      const tenant = await ctx.prisma.tenant.findUnique({ where: { slug: input.tenantSlug }, select: { id: true } })
      if (!tenant) throw new TRPCError({ code: 'NOT_FOUND' })

      const where = {
        tenantId: tenant.id,
        status:   'PUBLISHED' as const,
        ...(input.publicationId ? { publicationId: input.publicationId } : {}),
      }

      const [rows, total] = await Promise.all([
        ctx.prisma.submission.findMany({
          where,
          select: {
            id: true, title: true, abstract: true, keywords: true, doi: true, coAuthors: true, updatedAt: true, publishedAt: true,
            author:      { select: { firstName: true, lastName: true } },
            publication: { select: { id: true, title: true, issn: true } },
            issue:       { select: { id: true, volume: true, number: true, year: true, title: true, isSpecial: true } },
            // Retraction / concern flags for listings (the article page shows the text).
            notices:     { select: { type: true }, orderBy: { publishedAt: 'desc' } },
          },
          orderBy: { updatedAt: 'desc' },
          skip:    (input.page - 1) * input.limit,
          take:    input.limit,
        }),
        ctx.prisma.submission.count({ where }),
      ])

      const submissions = rows.map(r => ({ ...r, coAuthors: publicCoAuthors(r.coAuthors) }))
      return { submissions, total, page: input.page, limit: input.limit }
    }),

  article: publicProcedure
    .input(z.object({
      tenantSlug: z.string(),
      doi:        z.string(),
    }))
    .query(async ({ ctx, input }) => {
      const tenant = await ctx.prisma.tenant.findUnique({ where: { slug: input.tenantSlug }, select: { id: true } })
      if (!tenant) throw new TRPCError({ code: 'NOT_FOUND' })

      const s = await ctx.prisma.submission.findFirst({
        // Articles without a DOI are linked by their id.
        where:  { tenantId: tenant.id, status: 'PUBLISHED', OR: [{ doi: input.doi }, { id: input.doi, doi: null }] },
        select: {
          id: true, title: true, abstract: true, keywords: true, doi: true, coAuthors: true, licenseType: true, publishedAt: true,
          fundingStatement: true, coiStatement: true, dataAvailabilityStatement: true,
          author:      { select: { firstName: true, lastName: true, orcid: true, affiliation: true } },
          publication: { select: { id: true, title: true, issn: true, setupFiles: imageFiles } },
          issue: {
            select: {
              id: true, volume: true, number: true, year: true, title: true, isSpecial: true, publishedAt: true,
              setupFiles: { where: { kind: 'COVER' }, select: { id: true } },
            },
          },
          // Corrections, expressions of concern and retractions are part of
          // the public record (newest first).
          notices: {
            select:  { id: true, type: true, title: true, body: true, publishedAt: true },
            orderBy: { publishedAt: 'desc' },
          },
          outputs: publicOutputQuery,
          // Supplementary files an editor has approved.
          assets: {
            where:   { assetType: 'SUPPLEMENTARY', status: 'APPROVED' },
            select:  { id: true, filename: true, fileSizeBytes: true, figureLabel: true, caption: true },
            orderBy: { uploadedAt: 'asc' },
          },
        },
      })
      if (!s) throw new TRPCError({ code: 'NOT_FOUND' })

      const { settings, publisher } = await journalProductionSettings(ctx.prisma, tenant.id, s.publication.id)
      // An article's own date: a later round of its issue publishes later.
      const publishedAt = s.publishedAt ?? s.issue?.publishedAt ?? null
      const year = publishedAt?.getFullYear() ?? s.issue?.year ?? new Date().getFullYear()
      const { publication: { setupFiles, ...publication }, issue, assets, outputs, ...rest } = s
      return {
        ...rest,
        outputs: publicOutputs(outputs),
        publishedAt,
        supplementary: assets,
        coAuthors: publicCoAuthors(s.coAuthors),
        publication: {
          ...publication,
          logoId: setupFiles.find(f => f.kind === 'LOGO')?.id ?? null,
          coverId: setupFiles.find(f => f.kind === 'COVER')?.id ?? null,
        },
        issue: issue ? { ...issue, setupFiles: undefined, coverId: issue.setupFiles[0]?.id ?? null } : null,
        licence: s.licenseType ? { type: s.licenseType, ...LICENSE_INFO[s.licenseType] } : null,
        copyright: copyrightStatement(settings.licence, year, publisher?.name ?? null).statement,
      }
    }),

  // Get download URL for a public output (no auth required)
  outputDownloadUrl: publicProcedure
    .input(z.object({
      tenantSlug: z.string(),
      outputId:   z.string().uuid(),
    }))
    .query(async ({ ctx, input }) => {
      const output = await ctx.prisma.output.findFirst({
        where:   { id: input.outputId, status: 'COMPLETED', submission: { tenant: { slug: input.tenantSlug }, status: 'PUBLISHED' } },
        select:  { minioKey: true, format: true, submission: { select: { outputs: publicOutputQuery } } },
      })
      // Only a file the article page lists can be downloaded.
      if (!output || !publicOutputs(output.submission.outputs).some(o => o.id === input.outputId))
        throw new TRPCError({ code: 'NOT_FOUND' })
      const url = await ctx.minio.client.presignedGetObject(ctx.minio.bucket, output.minioKey, 3600)
      return { url, format: output.format }
    }),

  // Same for an approved supplementary file, saved under its own name.
  supplementaryDownloadUrl: publicProcedure
    .input(z.object({ tenantSlug: z.string(), assetId: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      const asset = await ctx.prisma.asset.findFirst({
        where: {
          id: input.assetId, assetType: 'SUPPLEMENTARY', status: 'APPROVED',
          submission: { tenant: { slug: input.tenantSlug }, status: 'PUBLISHED' },
        },
        select: { minioKey: true, filename: true },
      })
      if (!asset) throw new TRPCError({ code: 'NOT_FOUND' })
      const name = encodeURIComponent(asset.filename).replace(/['()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
      const url = await ctx.minio.client.presignedGetObject(ctx.minio.bucket, asset.minioKey, 3600, {
        'response-content-disposition': `attachment; filename*=UTF-8''${name}`,
      })
      return { url }
    }),

  // Logos and covers are public by nature (journal home page, article page);
  // nothing else a publisher uploads (author kits, fonts, ICC profiles) is
  // reachable without signing in.
  imageUrl: publicProcedure
    .input(z.object({ tenantSlug: z.string(), fileId: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      const f = await ctx.prisma.setupFile.findFirst({
        where: { id: input.fileId, kind: { in: ['LOGO', 'COVER'] }, tenant: { slug: input.tenantSlug } },
        select: { minioKey: true, mimeType: true },
      })
      if (!f) throw new TRPCError({ code: 'NOT_FOUND' })
      // Served as the image type PubFlow checked at upload (W20), not the
      // type the uploader's browser claimed, so it can never open as a page.
      const url = await ctx.minio.client.presignedGetObject(ctx.minio.bucket, f.minioKey, 3600, {
        'response-content-type': f.mimeType,
      })
      return { url }
    }),
})
