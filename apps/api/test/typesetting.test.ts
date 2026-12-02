// Regression coverage: typesetting.triggerJob used to create the Output
// row (status QUEUED) *before* validating the engine/format combination,
// so a rejected request — most commonly PANDOC + PDF_PRINT/PDF_WEB, which
// services/pandoc can never produce (no TeX engine installed) — still left
// a permanent Output row stuck at QUEUED forever, since the job was never
// actually enqueued to move it out of that state.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { QUEUES } from '@pubflow/types'
import { prisma } from '../src/lib/prisma.js'
import { makeCaller, getQueues, registerTestFileForCleanup } from './caller.js'
import { createProofFixture, type ApiFixture } from './fixtures.js'

let fx: ApiFixture
let typesetter: ReturnType<typeof makeCaller>
const queues = getQueues()
const teardownSharedConnections = registerTestFileForCleanup()

async function drainLatestJob(queueName: string, submissionId: string) {
  const queue = queues[queueName as keyof typeof queues]
  const jobs = await queue.getJobs(['waiting', 'delayed', 'prioritized'], 0, 50)
  const mine = jobs.filter((j) => (j.data as { submissionId?: string }).submissionId === submissionId)
  for (const j of mine) await j.remove()
  return mine
}

beforeAll(async () => {
  fx = await createProofFixture('typesetting')
  typesetter = makeCaller({ id: fx.typesetterId, tenantId: fx.tenantId, role: 'TYPESETTER' })
  await prisma.manuscript.create({
    data: {
      submissionId: fx.submissionId, format: 'DOCX', isLatest: true,
      minioPath: 'm', minioKey: `manuscripts/${fx.submissionId}/m.docx`, fileSizeBytes: 10,
    },
  })
})
afterAll(async () => {
  await fx.cleanup()
  await teardownSharedConnections()
})

describe('typesetting.triggerJob', () => {
  it('rejects PANDOC + PDF_PRINT and leaves no Output row behind', async () => {
    const before = await prisma.output.count({ where: { submissionId: fx.submissionId } })

    await expect(typesetter.typesetting.triggerJob({
      submissionId: fx.submissionId, engine: 'PANDOC', outputFormat: 'PDF_PRINT',
    })).rejects.toThrow(/not supported by Pandoc/i)

    const after = await prisma.output.count({ where: { submissionId: fx.submissionId } })
    expect(after).toBe(before)
    expect(await drainLatestJob(QUEUES.PANDOC, fx.submissionId)).toHaveLength(0)
  })

  it('rejects PANDOC + PDF_WEB the same way', async () => {
    const before = await prisma.output.count({ where: { submissionId: fx.submissionId } })
    await expect(typesetter.typesetting.triggerJob({
      submissionId: fx.submissionId, engine: 'PANDOC', outputFormat: 'PDF_WEB',
    })).rejects.toThrow(/not supported by Pandoc/i)
    expect(await prisma.output.count({ where: { submissionId: fx.submissionId } })).toBe(before)
  })

  it('accepts PANDOC + EPUB, creating exactly one QUEUED Output and enqueuing the job', async () => {
    const res = await typesetter.typesetting.triggerJob({
      submissionId: fx.submissionId, engine: 'PANDOC', outputFormat: 'EPUB',
    })
    expect(res.status).toBe('QUEUED')

    const output = await prisma.output.findUnique({ where: { id: res.outputId } })
    expect(output?.status).toBe('QUEUED')
    expect(output?.engine).toBe('PANDOC')

    const jobs = await drainLatestJob(QUEUES.PANDOC, fx.submissionId)
    expect(jobs).toHaveLength(1)
    expect((jobs[0]!.data as { outputId?: string }).outputId).toBe(res.outputId)

    await prisma.output.delete({ where: { id: res.outputId } })
  })

  it('rejects LATEX for a non-PDF format instead of queuing "LATEX for HTML"', async () => {
    const before = await prisma.output.count({ where: { submissionId: fx.submissionId } })
    await expect(typesetter.typesetting.triggerJob({
      submissionId: fx.submissionId, engine: 'LATEX', outputFormat: 'HTML',
    })).rejects.toThrow(/only produces PDF/i)
    expect(await prisma.output.count({ where: { submissionId: fx.submissionId } })).toBe(before)
    expect(await drainLatestJob(QUEUES.LATEX, fx.submissionId)).toHaveLength(0)
  })

  it('LATEX on a Word manuscript queues the job with inputFormat "docx" so the worker converts it first', async () => {
    const res = await typesetter.typesetting.triggerJob({
      submissionId: fx.submissionId, engine: 'LATEX', outputFormat: 'PDF_PRINT',
    })
    const jobs = await drainLatestJob(QUEUES.LATEX, fx.submissionId)
    expect(jobs).toHaveLength(1)
    expect((jobs[0]!.data as { inputFormat?: string }).inputFormat).toBe('docx')
    await prisma.output.delete({ where: { id: res.outputId } })
  })

  describe('LATEX input formats', () => {
    async function withManuscript(format: 'DOCX' | 'LATEX' | 'ZIP' | 'PDF' | 'RTF', filename: string, fn: () => Promise<void>) {
      await prisma.manuscript.updateMany({ where: { submissionId: fx.submissionId }, data: { isLatest: false } })
      const ms = await prisma.manuscript.create({
        data: {
          submissionId: fx.submissionId, format, isLatest: true,
          minioPath: 'm', minioKey: `manuscripts/${fx.submissionId}/${filename}`, fileSizeBytes: 10,
        },
      })
      try { await fn() } finally {
        await prisma.manuscript.delete({ where: { id: ms.id } })
        await prisma.manuscript.updateMany({ where: { submissionId: fx.submissionId, format: 'DOCX' }, data: { isLatest: true } })
      }
    }

    it.each([
      ['ZIP', 'sources.zip', 'zip'],
      ['ZIP', 'sources.7z', '7z'],
      ['LATEX', 'paper.tex', 'latex'],
    ] as const)('%s (%s) is queued as inputFormat %s', async (format, filename, expected) => {
      await withManuscript(format, filename, async () => {
        const res = await typesetter.typesetting.triggerJob({
          submissionId: fx.submissionId, engine: 'LATEX', outputFormat: 'PDF_WEB',
        })
        const jobs = await drainLatestJob(QUEUES.LATEX, fx.submissionId)
        expect((jobs[0]!.data as { inputFormat?: string }).inputFormat).toBe(expected)
        await prisma.output.delete({ where: { id: res.outputId } })
      })
    })

    it.each([
      ['PDF', 'final.pdf', /PDF manuscripts can't be typeset/],
      ['RTF', 'paper.rtf', /RTF manuscripts can't be typeset/],
      ['ZIP', 'sources.rar', /\.rar archives can't be typeset/],
      ['DOCX', 'old.doc', /Legacy \.doc files/],
    ] as const)('%s (%s) is rejected upfront with no Output row', async (format, filename, message) => {
      await withManuscript(format, filename, async () => {
        const before = await prisma.output.count({ where: { submissionId: fx.submissionId } })
        await expect(typesetter.typesetting.triggerJob({
          submissionId: fx.submissionId, engine: 'LATEX', outputFormat: 'PDF_PRINT',
        })).rejects.toThrow(message)
        expect(await prisma.output.count({ where: { submissionId: fx.submissionId } })).toBe(before)
      })
    })
  })
})
