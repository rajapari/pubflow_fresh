// pandocProcessor had zero dedicated test coverage before this — the
// actual conversion pipeline was verified live (real pandoc, real HTML/
// EPUB output) in a manual session, not as a repeatable test. This covers
// a successful conversion persisting the right Output fields, and the
// error path parsing the Pandoc service's JSON body instead of dumping it
// raw (the same `throw new Error(await res.text())` bug fixed for
// latex.ts's identical pattern).
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest'
import type { Job } from 'bullmq'
import { pandocProcessor } from '../src/processors/pandoc.js'
import { prisma } from '../src/lib/prisma.js'
import { createFixture, uploadFixture, type Fixture } from './helpers.js'

let fx: Fixture

beforeAll(async () => { fx = await createFixture('pandoc') })
afterAll(async () => { await fx.cleanup() })
afterEach(() => vi.unstubAllGlobals())

async function makeOutput(format: 'HTML' | 'EPUB' = 'HTML') {
  return prisma.output.create({
    data: { submissionId: fx.submissionId, format, engine: 'PANDOC', minioKey: '', status: 'QUEUED' },
  })
}

describe('pandocProcessor', () => {
  it('a successful conversion persists minioKey/fileSizeBytes and marks COMPLETED', async () => {
    const key = await uploadFixture(`test-fixtures/${fx.submissionId}/doc.md`, '# Hello\n\nReal conversion test.')
    const output = await makeOutput('HTML')
    const htmlB64 = Buffer.from('<html><body>Hello</body></html>', 'utf-8').toString('base64')

    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true, status: 200,
      json: async () => ({ content: htmlB64, errors: [], warnings: [], metadata: {} }),
    })))

    const result = await pandocProcessor({
      data: {
        type: 'PANDOC', submissionId: fx.submissionId, outputId: output.id, inputMinioKey: key,
        inputFormat: 'markdown', outputFormat: 'html', options: { citationStyle: 'apa' },
      },
    } as Job) as { outputKey: string; fileSizeBytes: number }

    expect(result.outputKey).toContain(output.id)
    const updated = await prisma.output.findUniqueOrThrow({ where: { id: output.id } })
    expect(updated.status).toBe('COMPLETED')
    expect(updated.fileSizeBytes).toBeGreaterThan(0)
    expect(updated.errorMessage).toBeNull()
  })

  it('a failed conversion stores the parsed error, not the raw JSON response body', async () => {
    const key = await uploadFixture(`test-fixtures/${fx.submissionId}/bad.md`, '# Hello')
    const output = await makeOutput('HTML')

    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: false, status: 500,
      text: async () => JSON.stringify({ error: 'pandoc: unknown input format' }),
    })))

    await expect(pandocProcessor({
      data: {
        type: 'PANDOC', submissionId: fx.submissionId, outputId: output.id, inputMinioKey: key,
        inputFormat: 'markdown', outputFormat: 'html', options: { citationStyle: 'apa' },
      },
    } as Job)).rejects.toThrow()

    const updated = await prisma.output.findUniqueOrThrow({ where: { id: output.id } })
    expect(updated.status).toBe('FAILED')
    expect(updated.errorMessage).toContain('pandoc: unknown input format')
    expect(updated.errorMessage?.trimStart().startsWith('{')).toBe(false)
  })
})
