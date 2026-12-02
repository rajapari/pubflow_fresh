// latexProcessor had zero dedicated test coverage before this — the actual
// compile pipeline was verified live (real xelatex, real PDF bytes) in a
// manual session, not as a repeatable test. This covers what a test can:
// a successful compile persisting the right Output fields, and the error
// path parsing the LaTeX service's JSON body instead of dumping it raw
// (`throw new Error(await res.text())` used to store the whole unparsed
// JSON blob as errorMessage — unreadable once truncated for display).
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest'
import { UnrecoverableError, type Job } from 'bullmq'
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

  // Word manuscripts used to be sent to the compiler as raw .docx bytes,
  // which failed with "Missing \begin{document}". They must go through
  // Pandoc first, with the extracted images passed along as resources.
  it('a DOCX manuscript is converted via Pandoc and compiled with its extracted images', async () => {
    const key = await uploadFixture(`test-fixtures/${fx.submissionId}/paper.docx`, 'PK-fake-docx-bytes')
    const output = await makeOutput()
    const calls: Array<{ url: string; body: Record<string, any> }> = []

    vi.stubGlobal('fetch', vi.fn(async (url: string, init: { body: string }) => {
      const body = JSON.parse(init.body)
      calls.push({ url, body })
      if (url.endsWith('/convert')) {
        return {
          ok: true, status: 200,
          json: async () => ({
            content: Buffer.from('\\documentclass{article}\\begin{document}\\includegraphics{./media/image1.png}\\end{document}').toString('base64'),
            media: { 'media/image1.png': Buffer.from('PNG').toString('base64') },
          }),
        }
      }
      return { ok: true, status: 200, json: async () => ({ pdf: TINY_PDF_BASE64, logs: '', errors: [] }) }
    }))

    await latexProcessor({
      data: { type: 'LATEX', submissionId: fx.submissionId, outputId: output.id, inputMinioKey: key, inputFormat: 'docx', documentClass: 'article', engine: 'xelatex', passes: 1 },
    } as Job)

    expect(calls[0]!.url).toMatch(/\/convert$/)
    expect(calls[0]!.body).toMatchObject({ inputFormat: 'docx', outputFormat: 'latex', extractMedia: true, variables: { documentclass: 'article' } })
    // Without the multilingual preamble, non-Latin scripts vanish silently.
    expect(calls[0]!.body.variables['header-includes']).toContain('onchar=ids fonts')
    expect(calls[1]!.url).toMatch(/\/compile$/)
    expect(calls[1]!.body.engine).toBe('lualatex')
    expect(calls[1]!.body.source).toContain('\\begin{document}')
    expect(calls[1]!.body.source).not.toContain('PK-fake-docx-bytes')
    expect(Object.keys(calls[1]!.body.resources)).toContain('media/image1.png')
    const updated = await prisma.output.findUniqueOrThrow({ where: { id: output.id } })
    expect(updated.status).toBe('COMPLETED')
  })

  it('a ZIP bundle is sent to the compiler as an archive, not as source text', async () => {
    const key = await uploadFixture(`test-fixtures/${fx.submissionId}/sources.zip`, 'PK-fake-zip')
    const output = await makeOutput()
    let compileBody: Record<string, any> = {}
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: { body: string }) => {
      compileBody = JSON.parse(init.body)
      return { ok: true, status: 200, json: async () => ({ pdf: TINY_PDF_BASE64, logs: '', errors: [] }) }
    }))

    await latexProcessor({
      data: { type: 'LATEX', submissionId: fx.submissionId, outputId: output.id, inputMinioKey: key, inputFormat: 'zip', documentClass: 'article', engine: 'xelatex', passes: 1 },
    } as Job)

    expect(compileBody.archiveName).toBe('bundle.zip')
    expect(Buffer.from(compileBody.archive, 'base64').toString()).toBe('PK-fake-zip')
    expect(compileBody.source).toBeUndefined()
  })

  it('an empty PDF from the service is recorded as FAILED, never COMPLETED with 0 bytes', async () => {
    const key = await uploadFixture(`test-fixtures/${fx.submissionId}/empty.tex`, '\\documentclass{article}\\begin{document}\\end{document}')
    const output = await makeOutput()
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true, status: 200, json: async () => ({ pdf: '', logs: '', errors: [] }),
    })))

    await expect(latexProcessor({
      data: { type: 'LATEX', submissionId: fx.submissionId, outputId: output.id, inputMinioKey: key, documentClass: 'article', engine: 'xelatex', passes: 1 },
    } as Job)).rejects.toThrow(/empty PDF/)

    const updated = await prisma.output.findUniqueOrThrow({ where: { id: output.id } })
    expect(updated.status).toBe('FAILED')
    expect(updated.fileSizeBytes).toBeNull()
  })

  it('a blank Word manuscript fails fast with a plain message and is not retried', async () => {
    const key = await uploadFixture(`test-fixtures/${fx.submissionId}/blank.docx`, 'PK-blank')
    const output = await makeOutput()
    const fetchMock = vi.fn(async () => ({
      ok: true, status: 200,
      json: async () => ({ content: Buffer.from('\\documentclass{article}\n\\begin{document}\n\n\\end{document}').toString('base64'), media: {} }),
    }))
    vi.stubGlobal('fetch', fetchMock)

    const err = await latexProcessor({
      data: { type: 'LATEX', submissionId: fx.submissionId, outputId: output.id, inputMinioKey: key, inputFormat: 'docx', documentClass: 'article', engine: 'xelatex', passes: 1 },
    } as Job).catch(e => e)

    expect(err).toBeInstanceOf(UnrecoverableError)
    expect(fetchMock).toHaveBeenCalledTimes(1) // converted, never sent to the compiler
    const updated = await prisma.output.findUniqueOrThrow({ where: { id: output.id } })
    expect(updated.status).toBe('FAILED')
    expect(updated.errorMessage).toMatch(/^The manuscript is empty/)
  })

  it('a compile failure with a log is not retried, and the headline survives truncation of a long log', async () => {
    const key = await uploadFixture(`test-fixtures/${fx.submissionId}/long-fail.tex`, '\\documentclass{article}\\begin{document}\\bad\\end{document}')
    const output = await makeOutput()
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: false, status: 500,
      text: async () => JSON.stringify({ error: 'Compile failed on pass 1', log: `${'(/usr/share/texlive/some/package.sty)\n'.repeat(400)}! Undefined control sequence.` }),
    })))

    const err = await latexProcessor({
      data: { type: 'LATEX', submissionId: fx.submissionId, outputId: output.id, inputMinioKey: key, documentClass: 'article', engine: 'xelatex', passes: 1 },
    } as Job).catch(e => e)

    expect(err).toBeInstanceOf(UnrecoverableError)
    const updated = await prisma.output.findUniqueOrThrow({ where: { id: output.id } })
    expect(updated.errorMessage).toMatch(/^Compile failed on pass 1\n…/)
    expect(updated.errorMessage).toContain('! Undefined control sequence.')
    expect(updated.errorMessage!.length).toBeLessThan(3700)
  })

  it('a service crash with no compiler log stays retryable', async () => {
    const key = await uploadFixture(`test-fixtures/${fx.submissionId}/crash.tex`, '\\documentclass{article}\\begin{document}x\\end{document}')
    const output = await makeOutput()
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 502, text: async () => '<html>Bad Gateway</html>' })))

    const err = await latexProcessor({
      data: { type: 'LATEX', submissionId: fx.submissionId, outputId: output.id, inputMinioKey: key, documentClass: 'article', engine: 'xelatex', passes: 1 },
    } as Job).catch(e => e)

    expect(err).toBeInstanceOf(Error)
    expect(err).not.toBeInstanceOf(UnrecoverableError)
  })

  it('a failed Word→LaTeX conversion is recorded as a conversion error, not a compile error', async () => {
    const key = await uploadFixture(`test-fixtures/${fx.submissionId}/broken.docx`, 'not really a docx')
    const output = await makeOutput()
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: false, status: 500,
      text: async () => JSON.stringify({ error: 'couldn\'t unpack docx container' }),
    })))

    await expect(latexProcessor({
      data: { type: 'LATEX', submissionId: fx.submissionId, outputId: output.id, inputMinioKey: key, inputFormat: 'docx', documentClass: 'article', engine: 'xelatex', passes: 1 },
    } as Job)).rejects.toThrow()

    const updated = await prisma.output.findUniqueOrThrow({ where: { id: output.id } })
    expect(updated.status).toBe('FAILED')
    expect(updated.errorMessage).toContain('Converting the DOCX manuscript to LaTeX failed')
    expect(updated.errorMessage).toContain('couldn\'t unpack docx container')
  })
})
