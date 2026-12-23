import { z } from 'zod'
import { TRPCError } from '@trpc/server'
import { router, protectedProcedure } from '../trpc/procedures.js'
import { QUEUES, normalizeTemplateClassName } from '@pubflow/types'
import { defaultLayoutTemplate } from '../lib/production-scope.js'

// Books add their own production stages (X4): parts ready to join, a book
// of parts at assembly, indexing and final proofs.
const EARLY_PRODUCTION: string[] = ['ACCEPTED', 'COPY_EDITING', 'ARTWORK_PROCESSING']
const TYPESETTING_STATUSES = ['ACCEPTED', 'COPY_EDITING', 'ARTWORK_PROCESSING', 'TYPESETTING', 'PROOF_REVIEW', 'READY_FOR_ASSEMBLY', 'ASSEMBLY', 'INDEXING', 'FINAL_PROOFS', 'APPROVED', 'PUBLISHED'] as const
// editorProcedure requires rank >= SECTION_EDITOR (60), which excludes
// TYPESETTER (50) — but this whole page/queue exists FOR typesetters. Using
// protectedProcedure + this explicit list instead of editorProcedure lets
// the role actually named after the stage use its own dedicated queue.
const TYPESETTING_ROLES = ['TYPESETTER', 'SECTION_EDITOR', 'EDITOR_IN_CHIEF', 'SUPER_ADMIN', 'PRODUCTION_EDITOR', 'VENDOR_MANAGER',
  'PUBLISHER_MANAGER', 'PROJECT_EDITOR']
// Who may look at typeset outputs: the above, and an indexer working on a
// book's page proofs (X5).
const OUTPUT_READERS = [...TYPESETTING_ROLES, 'INDEXER']

// Typesetting never produces DOCX (see triggerJob's outputFormat enum).
// DOCX outputs are leftovers from the retired upload "normalisation" job,
// which created one per manuscript upload — mostly FAILED — and they buried
// the real typeset outputs on this page.
const TYPESET_OUTPUTS = { format: { not: 'DOCX' as const } }

// What the LaTeX worker receives for each stored manuscript type. The
// stored ManuscriptFormat alone isn't enough: 'DOCX' also covers legacy
// .doc uploads (application/msword) and 'ZIP' also covers .7z and .rar,
// so the file extension decides between those.
function latexInputFormat(format: string, minioKey: string): string {
  const ext = minioKey.split('.').pop()?.toLowerCase() ?? ''
  switch (format) {
    case 'LATEX':    return 'latex'
    case 'ODT':      return 'odt'
    case 'MARKDOWN': return 'markdown'
    case 'DOCX':
      if (ext === 'doc')
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Legacy .doc files can\'t be typeset — re-save the manuscript as .docx and upload it again' })
      return 'docx'
    case 'ZIP':
      if (ext === 'zip' || ext === '7z') return ext
      throw new TRPCError({ code: 'BAD_REQUEST', message: `.${ext} archives can't be typeset — re-pack the LaTeX sources as a .zip or .7z` })
    case 'RTF':
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'RTF manuscripts can\'t be typeset — upload the manuscript as .docx' })
    default:
      throw new TRPCError({ code: 'BAD_REQUEST', message: `${format} manuscripts can't be typeset — upload the Word, LaTeX or ZIP source` })
  }
}

export const typeSettingRouter = router({
  listSubmissions: protectedProcedure
    .input(z.object({
      status: z.enum(TYPESETTING_STATUSES).optional(),
      page:   z.number().min(1).default(1),
      limit:  z.number().min(1).max(100).default(20),
    }))
    .query(async ({ ctx, input }) => {
      const { user, prisma } = ctx
      if (!TYPESETTING_ROLES.includes(user.role))
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Only typesetters and editors can view the typesetting queue' })
      const where: Record<string, unknown> = {
        tenantId: user.tenantId,
        status: input.status ?? { in: [...TYPESETTING_STATUSES] },
      }

      const [submissions, total] = await Promise.all([
        prisma.submission.findMany({
          where,
          include: {
            author:      { select: { id: true, firstName: true, lastName: true } },
            publication: { select: { id: true, title: true } },
            outputs:     { where: TYPESET_OUTPUTS, orderBy: { createdAt: 'desc' }, take: 3 },
            // The row's "N outputs" label used outputs.length, which the
            // take: 3 above caps — a submission with 9 outputs said "3".
            _count:      { select: { outputs: { where: TYPESET_OUTPUTS } } },
            manuscripts: { where: { isLatest: true } },
          },
          orderBy: { updatedAt: 'desc' },
          skip: (input.page - 1) * input.limit,
          take: input.limit,
        }),
        prisma.submission.count({ where }),
      ])

      return { submissions, total, page: input.page, limit: input.limit }
    }),

  listOutputs: protectedProcedure
    .input(z.object({ submissionId: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      const { user, prisma } = ctx
      // Production staff only: this used to list any paper's typeset
      // outputs to anyone in the organisation, authors included.
      if (!OUTPUT_READERS.includes(user.role))
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Only production staff see typeset outputs here' })
      const sub = await prisma.submission.findFirst({
        where: { id: input.submissionId, tenantId: user.tenantId },
      })
      if (!sub) throw new TRPCError({ code: 'NOT_FOUND' })

      return prisma.output.findMany({
        where:   { submissionId: input.submissionId, ...TYPESET_OUTPUTS },
        orderBy: { createdAt: 'desc' },
      })
    }),

  triggerJob: protectedProcedure
    .input(z.object({
      submissionId: z.string().uuid(),
      engine:       z.enum(['LATEX', 'PANDOC', 'SCRIBUS']),
      outputFormat: z.enum(['PDF_PRINT', 'PDF_WEB', 'EPUB', 'HTML', 'JATS_XML']),
      // Ported publisher layout to typeset against (see layoutTemplate router).
      templateId:   z.string().uuid().optional(),
    }))
    .mutation(async ({ ctx, input }) => {
      const { user, prisma, queues } = ctx
      if (!TYPESETTING_ROLES.includes(user.role))
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Only typesetters and editors can trigger typesetting jobs' })
      const sub = await prisma.submission.findFirst({
        where:   { id: input.submissionId, tenantId: user.tenantId },
        include: {
          manuscripts: { where: { isLatest: true } },
          publication: { select: { id: true } },
        },
      })
      if (!sub) throw new TRPCError({ code: 'NOT_FOUND' })
      if (!TYPESETTING_STATUSES.includes(sub.status as typeof TYPESETTING_STATUSES[number]))
        throw new TRPCError({ code: 'BAD_REQUEST', message: `Submission must be in a production stage (currently ${sub.status})` })
      // OBS-20: the typesetter's work starts at Typesetting. Before that the
      // text is still being copyedited and the figures prepared, so outputs
      // made earlier would be typeset from the wrong text. Production staff
      // can still make a draft earlier.
      if (user.role === 'TYPESETTER' && EARLY_PRODUCTION.includes(sub.status))
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Typesetting opens once the paper reaches the typesetting stage. It is still being copyedited or its figures prepared.' })
      // New outputs go straight onto the public page, unproofed.
      if (sub.status === 'PUBLISHED')
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'This article is published, so its files can no longer be regenerated' })
      // X1: with a content master, every file is made from it (Scribus
      // still lays out the manuscript itself).
      const master = input.engine === 'SCRIBUS' ? null : await prisma.contentMaster.findFirst({
        where: { submissionId: sub.id, isLatest: true, status: 'COMPLETED' },
        select: { id: true, kind: true, minioKey: true, media: true },
      })
      // A build under way would make this file from the old master (after
      // corrections, or a title change in the record) or, on the first
      // arrival at typesetting, from the manuscript while the master is
      // still coming: a file with the wrong text, or a second file once the
      // master is there. Wait for it. (Builds older than half an hour are
      // treated as stuck, not waited on.) Scribus lays out the manuscript.
      if (input.engine !== 'SCRIBUS') {
        const building = await prisma.contentMaster.findFirst({
          where: { submissionId: sub.id, status: { in: ['QUEUED', 'PROCESSING', 'RETRYING'] }, createdAt: { gt: new Date(Date.now() - 30 * 60_000) } },
          select: { id: true },
        })
        if (building)
          throw new TRPCError({ code: 'CONFLICT', message: 'The content master is being rebuilt. Generate the file once it is ready (see the content master panel).' })
      }
      const masterFormat = master ? (master.kind === 'JATS' ? 'jats' : 'bits') : null
      if (!sub.manuscripts[0] && !master)
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'No manuscript uploaded yet' })
      // LaTeX and Scribus only ever produce PDF. Without this, a stale
      // engine value from the web dialog queued "LATEX for HTML" and the
      // worker compiled a PDF that was then stored as an HTML output.
      if (input.engine !== 'PANDOC' && !['PDF_PRINT', 'PDF_WEB'].includes(input.outputFormat))
        throw new TRPCError({ code: 'BAD_REQUEST', message: `${input.engine} only produces PDF, not ${input.outputFormat}` })

      // Resolve the layout template: explicit id, else publication default.
      let template = null
      if (input.templateId) {
        template = await prisma.layoutTemplate.findFirst({
          where: { id: input.templateId, tenantId: user.tenantId },
        })
        if (!template) throw new TRPCError({ code: 'NOT_FOUND', message: 'Layout template not found' })
        if (template.status !== 'READY' || !template.generatedMinioKey)
          throw new TRPCError({ code: 'BAD_REQUEST', message: `Template is ${template.status}, not READY` })
      } else if (input.engine !== 'PANDOC') {
        // Journal default, else its publisher's, else organisation-wide.
        template = await defaultLayoutTemplate(prisma, user.tenantId, sub.publication.id, input.engine)
      }
      if (template && template.targetEngine !== input.engine)
        throw new TRPCError({ code: 'BAD_REQUEST', message: `Template targets ${template.targetEngine}, not ${input.engine}` })
      if (input.engine === 'SCRIBUS' && !template?.generatedMinioKey)
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Scribus typesetting requires a READY layout template' })

      // No PDF_PRINT/PDF_WEB entry on purpose: pandoc's own PDF path shells
      // out to pdflatex by default, and services/pandoc's image never
      // installs a TeX engine (confirmed live — every PDF request through
      // it 500s with "pdflatex not found"). The LATEX engine exists
      // specifically for PDF output (full TeX Live, see docker-compose.yml's
      // resource comment) — the check below already rejects an
      // engine/format combination Pandoc can't do with a clear BAD_REQUEST;
      // leaving PDF_PRINT/PDF_WEB out of this map is what makes that branch
      // actually fire for them instead of silently mapping to a broken path.
      const PANDOC_FORMAT: Record<string, string> = {
        EPUB:      'epub',
        HTML:      'html',
        JATS_XML:  'jats',
        DOCX:      'docx',
        BIBTEX:    'bibtex',
      }

      // Validate the Pandoc-specific combination *before* creating the
      // Output row below — this used to run after, so a rejected request
      // (e.g. PANDOC + PDF_PRINT, which the web UI's own dropdown used to
      // allow by mistake) still left a permanent Output row stuck at
      // QUEUED forever, since the throw happened before the job was ever
      // enqueued to move it out of that state.
      let pandocInputFormat = masterFormat ?? ''
      if (input.engine === 'PANDOC' && !master) {
        const pandocFmt = PANDOC_FORMAT[input.outputFormat]
        if (!pandocFmt) throw new TRPCError({ code: 'BAD_REQUEST', message: `${input.outputFormat} is not supported by Pandoc` })
        // PandocJobSchema.inputFormat only accepts docx/latex/markdown/odt —
        // PDF/RTF/ZIP manuscripts have no Pandoc conversion path and would
        // crash the worker on job.data validation if queued.
        const PANDOC_INPUT_FORMATS = new Set(['docx', 'latex', 'markdown', 'odt'])
        pandocInputFormat = sub.manuscripts[0].format.toLowerCase()
        if (!PANDOC_INPUT_FORMATS.has(pandocInputFormat))
          throw new TRPCError({ code: 'BAD_REQUEST', message: `${sub.manuscripts[0].format} manuscripts cannot be converted via Pandoc` })
      }
      const latexInput = input.engine !== 'LATEX' ? ''
        : masterFormat ?? latexInputFormat(sub.manuscripts[0].format, sub.manuscripts[0].minioKey)

      const output = await prisma.output.create({
        data: {
          submissionId: input.submissionId,
          format:       input.outputFormat,
          engine:       input.engine,
          minioKey:     '',
          status:       'QUEUED',
          // Validation warnings/errors on this file are emailed to them.
          requestedById: user.id,
          masterId: master?.id ?? null,
        },
      })

      const queueMap = { LATEX: QUEUES.LATEX, PANDOC: QUEUES.PANDOC, SCRIBUS: QUEUES.SCRIBUS } as const
      const jobData: Record<string, unknown> = {
        type:         input.engine,
        submissionId: input.submissionId,
        outputId:     output.id,
        inputMinioKey: master?.minioKey ?? sub.manuscripts[0].minioKey,
        ...(master ? { resourceKeys: master.media } : {}),
      }

      if (input.engine === 'PANDOC') {
        jobData['inputFormat']  = pandocInputFormat
        jobData['outputFormat'] = PANDOC_FORMAT[input.outputFormat]
        jobData['options']      = { citationStyle: 'apa' }
      } else if (input.engine === 'LATEX') {
        // Class name must match the generator's \ProvidesClass and the .cls
        // filename the worker writes — one shared normalizer guarantees it.
        const className = template ? normalizeTemplateClassName(template.name) : 'article'
        jobData['documentClass'] = className
        jobData['inputFormat']   = latexInput
        jobData['engine']        = 'xelatex'
        jobData['passes']        = 2
        if (template?.generatedMinioKey) {
          jobData['templateMinioKey']  = template.generatedMinioKey
          jobData['templateClassName'] = className
        }
      } else if (input.engine === 'SCRIBUS') {
        jobData['templateMinioKey'] = template!.generatedMinioKey
        jobData['contentMinioKey']  = sub.manuscripts[0].minioKey
        jobData['assetMinioKeys']   = []
        jobData['outputFormat']     = input.outputFormat === 'PDF_PRINT' ? 'PDF_X4' : 'PDF'
      }

      await queues[queueMap[input.engine]].add('typeset', jobData)

      return { outputId: output.id, status: 'QUEUED' }
    }),

  getOutputDownloadUrl: protectedProcedure
    .input(z.object({ outputId: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      const { user, prisma, minio } = ctx
      if (!OUTPUT_READERS.includes(user.role))
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Only production staff download typeset outputs here' })
      const output = await prisma.output.findFirst({
        where:   { id: input.outputId, submission: { tenantId: user.tenantId } },
        include: { submission: { select: { tenantId: true } } },
      })
      if (!output) throw new TRPCError({ code: 'NOT_FOUND' })
      if (!output.minioKey) throw new TRPCError({ code: 'BAD_REQUEST', message: 'Output not yet generated' })

      const url = await minio.client.presignedGetObject(minio.bucket, output.minioKey, 900)
      return { url, format: output.format, engine: output.engine }
    }),
})
