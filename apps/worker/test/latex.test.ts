// latexProcessor had zero dedicated test coverage before this — the actual
// compile pipeline was verified live (real xelatex, real PDF bytes) in a
// manual session, not as a repeatable test. This covers what a test can:
// a successful compile persisting the right Output fields, and the error
// path parsing the LaTeX service's JSON body instead of dumping it raw
// (`throw new Error(await res.text())` used to store the whole unparsed
// JSON blob as errorMessage — unreadable once truncated for display).
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest'
import type { Job } from 'bullmq'
import { latexProcessor } from '../src/processors/latex.js'
import { prisma } from '../src/lib/prisma.js'
import { createFixture, uploadFixture, type Fixture } from './helpers.js'

let fx: Fixture

beforeAll(async () => { fx = await createFixture('latex') })
afterAll(async () => { await fx.cleanup() })
afterEach(() => vi.unstubAllGlobals())

async function makeOutput() {
  return prisma.output.create({
    data: { submissionId: fx.submissionId, format: 'PDF_WEB', engine: 'LATEX', minioKey: '', status: 'QUEUED' },
  })
}

const TINY_PDF_BASE64 = Buffer.from('%PDF-1.4 fake').toString('base64')

describe('latexProcessor', () => {
  it('a successful compile persists minioKey/fileSizeBytes and marks COMPLETED', async () => {
    const key = await uploadFixture(`test-fixtures/${fx.submissionId}/doc.tex`, '\\documentclass{article}\\begin{document}Hi\\end{document}')
    const output = await makeOutput()

    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true, status: 200,
      json: async () => ({ pdf: TINY_PDF_BASE64, logs: 'ok', errors: [] }),
    })))

    const result = await latexProcessor({
      data: { type: 'LATEX', submissionId: fx.submissionId, outputId: output.id, inputMinioKey: key, documentClass: 'article', engine: 'xelatex', passes: 1 },
    } as Job) as { outputKey: string; fileSizeBytes: number }

    expect(result.outputKey).toContain(output.id)
    const updated = await prisma.output.findUniqueOrThrow({ where: { id: output.id } })
    expect(updated.status).toBe('COMPLETED')
    expect(updated.fileSizeBytes).toBeGreaterThan(0)
    expect(updated.errorMessage).toBeNull()
  })

  it('a failed compile stores the parsed error + log, not the raw JSON response body', async () => {
    const key = await uploadFixture(`test-fixtures/${fx.submissionId}/bad.tex`, '\\documentclass{article}% missing \\begin{document}')
    const output = await makeOutput()

    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: false, status: 500,
      text: async () => JSON.stringify({
        error: 'Compile failed on pass 1',
        log: 'Pass 1:\n! LaTeX Error: Missing \\begin{document}.',
        errors: ['Compile failed on pass 1'],
      }),
    })))

    await expect(latexProcessor({
      data: { type: 'LATEX', submissionId: fx.submissionId, outputId: output.id, inputMinioKey: key, documentClass: 'article', engine: 'xelatex', passes: 1 },
    } as Job)).rejects.toThrow()

    const updated = await prisma.output.findUniqueOrThrow({ where: { id: output.id } })
    expect(updated.status).toBe('FAILED')
    // The real fix under test: this must read as the actual compiler error,
    // not `{"error":"...","log":"..."}` dumped as one unparsed string.
    expect(updated.errorMessage).toContain('Compile failed on pass 1')
    expect(updated.errorMessage).toContain('Missing \\begin{document}')
    expect(updated.errorMessage?.trimStart().startsWith('{')).toBe(false)
  })
})
