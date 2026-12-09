import { z } from 'zod'
import { TRPCError } from '@trpc/server'
import { QUEUES } from '@pubflow/types'
import type { Prisma, LayoutEngine } from '@pubflow/db'
import { router, protectedProcedure, setupProcedure } from '../trpc/procedures.js'
import { assertScope, journalChain, scopeWhere, type Scope } from '../lib/production-scope.js'

// Publisher layout templates: upload an InDesign IDML or LaTeX template, then
// port it into a reusable Scribus (.sla) / LaTeX (.cls) asset that the
// typesetting stage consumes via `templateId`.
const sourcePrefix = (tenantId: string) => `templates/${tenantId}/sources/`

// One default per scope (journal, publisher or organisation) *per engine*:
// typesetting looks up the default for the engine it runs, so a Scribus
// default must not unset the LaTeX one.
async function clearDefaults(
  tx: Prisma.TransactionClient,
  tenantId: string, scope: Scope, targetEngine: LayoutEngine, exceptId?: string,
) {
  await tx.layoutTemplate.updateMany({
    where: { tenantId, ...scopeWhere(scope), targetEngine, ...(exceptId ? { id: { not: exceptId } } : {}) },
    data:  { isDefault: false },
  })
}

export const layoutTemplateRouter = router({
  // publicationId: what applies to that journal (journal + its publisher +
  // organisation). publisherId: that publisher's + organisation-wide.
  list: protectedProcedure
    .input(z.object({
      publicationId: z.string().uuid().optional(),
      publisherId:   z.string().uuid().optional(),
    }).default({}))
    .query(async ({ ctx, input }) => {
      const { user, prisma } = ctx
      let OR: object[] | undefined
      if (input.publicationId) OR = (await journalChain(prisma, user.tenantId, input.publicationId)).OR
      else if (input.publisherId) OR = [{ publisherId: input.publisherId, publicationId: null }, { publisherId: null, publicationId: null }]
      return prisma.layoutTemplate.findMany({
        where: { tenantId: user.tenantId, ...(OR ? { OR } : {}) },
        orderBy: [{ isDefault: 'desc' }, { updatedAt: 'desc' }],
      })
    }),

  byId: protectedProcedure
    .input(z.object({ id: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      const tpl = await ctx.prisma.layoutTemplate.findFirst({
        where: { id: input.id, tenantId: ctx.user.tenantId },
      })
      if (!tpl) throw new TRPCError({ code: 'NOT_FOUND' })
      return tpl
    }),

  getUploadUrl: setupProcedure
    .input(z.object({
      filename: z.string().min(1).max(255),
      mimeType: z.string(),
    }))
    .mutation(async ({ ctx, input }) => {
      // Filename goes into the object key, so keep it to safe characters
      // (no path separators or "..").
      const safe = input.filename.replace(/[^\w.-]+/g, '_').replace(/\.{2,}/g, '.').slice(-120)
      const minioKey = `${sourcePrefix(ctx.user.tenantId)}${Date.now()}_${safe}`
      const url = await ctx.minio.getPresignedUrl(minioKey)
      return { url, minioKey }
    }),

  // Register the uploaded publisher layout and queue the porting bot.
  create: setupProcedure
    .input(z.object({
      name:          z.string().min(2).max(150),
      sourceMinioKey: z.string().min(1),
      sourceFormat:  z.enum(['IDML', 'INDD', 'LATEX', 'PDF']),
      targetEngine:  z.enum(['SCRIBUS', 'LATEX']),
      publicationId: z.string().uuid().optional(),
      publisherId:   z.string().uuid().optional(),
      isDefault:     z.boolean().default(false),
    }))
    .mutation(async ({ ctx, input }) => {
      const { user, prisma, queues } = ctx
      await assertScope(prisma, user.tenantId, input)
      if (input.sourceFormat === 'LATEX' && input.targetEngine !== 'LATEX')
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'LaTeX sources can only target the LATEX engine' })
      // The porting bot reads this key, so it must be a file this tenant
      // uploaded through getUploadUrl, not another tenant's object.
      if (!input.sourceMinioKey.startsWith(sourcePrefix(user.tenantId)) || input.sourceMinioKey.includes('..'))
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Invalid template file' })
      try {
        await ctx.minio.client.statObject(ctx.minio.bucket, input.sourceMinioKey)
      } catch {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'The template file was not uploaded' })
      }

      const template = await prisma.$transaction(async (tx) => {
        if (input.isDefault)
          await clearDefaults(tx, user.tenantId, input, input.targetEngine)
        return tx.layoutTemplate.create({
          data: {
            tenantId:       user.tenantId,
            ...scopeWhere(input),
            name:           input.name,
            sourceFormat:   input.sourceFormat,
            targetEngine:   input.targetEngine,
            sourceMinioKey: input.sourceMinioKey,
            isDefault:      input.isDefault,
            status:         'DRAFT',
          },
        })
      })

      await queues[QUEUES.TEMPLATE].add('port-template', {
        type:          'TEMPLATE_PORT',
        templateId:    template.id,
        sourceMinioKey: input.sourceMinioKey,
        sourceFormat:  input.sourceFormat.toLowerCase(),
        targetEngine:  input.targetEngine,
      })

      return template
    }),

  // Rename, or make/unmake the default for its journal and engine.
  update: setupProcedure
    .input(z.object({
      id:        z.string().uuid(),
      name:      z.string().min(2).max(150).optional(),
      isDefault: z.boolean().optional(),
    }))
    .mutation(async ({ ctx, input }) => {
      const tpl = await ctx.prisma.layoutTemplate.findFirst({
        where: { id: input.id, tenantId: ctx.user.tenantId },
      })
      if (!tpl) throw new TRPCError({ code: 'NOT_FOUND' })
      return ctx.prisma.$transaction(async (tx) => {
        if (input.isDefault)
          await clearDefaults(tx, tpl.tenantId, tpl, tpl.targetEngine, tpl.id)
        return tx.layoutTemplate.update({
          where: { id: tpl.id },
          data: {
            ...(input.name      !== undefined ? { name: input.name } : {}),
            ...(input.isDefault !== undefined ? { isDefault: input.isDefault } : {}),
          },
        })
      })
    }),

  // Re-run the porting bot (e.g. after replacing the source file).
  reprocess: setupProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      const tpl = await ctx.prisma.layoutTemplate.findFirst({
        where: { id: input.id, tenantId: ctx.user.tenantId },
      })
      if (!tpl) throw new TRPCError({ code: 'NOT_FOUND' })

      await ctx.queues[QUEUES.TEMPLATE].add('port-template', {
        type:          'TEMPLATE_PORT',
        templateId:    tpl.id,
        sourceMinioKey: tpl.sourceMinioKey,
        sourceFormat:  tpl.sourceFormat.toLowerCase(),
        targetEngine:  tpl.targetEngine === 'SCRIBUS' ? 'SCRIBUS' : 'LATEX',
      })
      return { queued: true }
    }),

  getDownloadUrl: protectedProcedure
    .input(z.object({ id: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      const tpl = await ctx.prisma.layoutTemplate.findFirst({
        where: { id: input.id, tenantId: ctx.user.tenantId },
      })
      if (!tpl) throw new TRPCError({ code: 'NOT_FOUND' })
      if (!tpl.generatedMinioKey)
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Template not yet generated' })
      const url = await ctx.minio.client.presignedGetObject(ctx.minio.bucket, tpl.generatedMinioKey, 900)
      return { url, status: tpl.status }
    }),

  delete: setupProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      const tpl = await ctx.prisma.layoutTemplate.findFirst({
        where: { id: input.id, tenantId: ctx.user.tenantId },
      })
      if (!tpl) throw new TRPCError({ code: 'NOT_FOUND' })
      await ctx.prisma.layoutTemplate.delete({ where: { id: input.id } })
      return { success: true }
    }),
})
