// Page-layout and accessibility checks on finished outputs.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import type { Job } from 'bullmq'
import { randomUUID } from 'node:crypto'
import { prisma } from '../src/lib/prisma.js'
import { compileChecks, queueOutputChecks } from '../src/processors/output-checks.js'
import { preflightProcessor } from '../src/processors/preflight.js'
import { createFixture, uploadFixture, type Fixture } from './helpers.js'

describe('LaTeX log', () => {
  it('reports only what the last pass still complains about', () => {
    const logs = "Pass 1:\nLaTeX Warning: Reference `sec:a' on page 1 undefined on input line 9.\n\nPass 2:\n"
      + "LaTeX Warning: Citation `smith2010' on page 2 undefined on input line 12.\n"
      + 'Overfull \\hbox (42.7pt too wide) in paragraph at lines 3--4\nOverfull \\hbox (1.2pt too wide) in paragraph at lines 5--6\n'
    const checks = compileChecks(logs)
    expect(checks.map(c => c.id)).toEqual(['latex_overfull', 'latex_citations'])
    expect(checks[0]!.detail).toBe('LaTeX could not fit 1 line; the worst is 15 mm too wide')
  })

  it('joins log lines TeX has broken', () => {
    const line = "LaTeX Warning: Citation `a-very-long-citation-key-that-runs-over-the-end-of-the-line-2010' on page 1 undefined on input line 1."
    const logs = 'Pass 1:\n' + line.slice(0, 79) + '\n' + line.slice(79) + '\n'
    expect(compileChecks(logs)[0]!.detail).toContain('a-very-long-citation-key-that-runs-over-the-end-of-the-line-2010')
  })

  it('is quiet about a clean compile', () => expect(compileChecks('Pass 1:\nOutput written on doc.pdf (3 pages).')).toEqual([]))
})

it('queues layout only for PDFs', async () => {
  const add = vi.fn()
  const base = { submissionId: randomUUID(), outputId: randomUUID(), inputMinioKey: 'k' }
  await queueOutputChecks({ add } as never, { ...base, kind: 'pdf' })
  await queueOutputChecks({ add } as never, { ...base, kind: 'epub' })
  expect(add.mock.calls.map(c => c[1].type)).toEqual(['LAYOUT', 'ACCESSIBILITY', 'ACCESSIBILITY'])
})

describe('with the live preflight service', () => {
  let f: Fixture
  beforeAll(async () => { f = await createFixture('outbots') })
  afterAll(async () => { await f.cleanup() })

  async function run(type: 'LAYOUT' | 'ACCESSIBILITY', kind: string, content: string, compile: unknown[] = []) {
    const key = await uploadFixture(`test/${randomUUID()}/out`, content, 'application/octet-stream')
    const out = await prisma.output.create({
      data: { submissionId: f.submissionId, format: kind === 'pdf' ? 'PDF_PRINT' : 'HTML', engine: 'PANDOC', minioKey: key, status: 'COMPLETED' },
    })
    const job = { data: { type, kind, submissionId: f.submissionId, outputId: out.id, inputMinioKey: key, compile } } as Job
    const threw = await preflightProcessor(job).then(() => false, () => true)
    return { threw, out: await prisma.output.findUniqueOrThrow({ where: { id: out.id } }) }
  }

  // PyMuPDF rebuilds the missing xref table.
  const PDF = '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 300]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n'

  it('stores both reports on a PDF', async () => {
    const layout = (await run('LAYOUT', 'pdf', PDF, [{ id: 'latex_labels', label: 'Repeated labels', status: 'warn', detail: 'x' }])).out.layoutReport as any
    expect(layout.status).toBe('warn')
    expect(layout.checks.map((c: any) => c.id)).toEqual(expect.arrayContaining(['latex_labels', 'blank_pages']))
    const a11y = (await run('ACCESSIBILITY', 'pdf', PDF)).out.accessibilityReport as any
    expect(a11y.checks.find((c: any) => c.id === 'tagged').status).toBe('warn')
  })

  it('reads HTML', async () => {
    const { out } = await run('ACCESSIBILITY', 'html', '<html lang="en"><body><h1>A</h1><img src="x.png"></body></html>')
    expect((out.accessibilityReport as any).checks.filter((c: any) => c.status === 'warn').map((c: any) => c.id)).toEqual(['alt'])
  })

  it('records a failure without touching the output itself', async () => {
    const { threw, out } = await run('LAYOUT', 'pdf', 'not a pdf')
    expect(threw).toBe(true)
    expect((out.layoutReport as any).status).toBe('error')
    expect(out.status).toBe('COMPLETED')
  })
})
