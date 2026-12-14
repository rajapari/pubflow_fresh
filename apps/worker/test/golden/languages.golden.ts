// X6 — language test sets and golden files.
//
// Each set in ./languages (English, Tamil, Hindi, Arabic, Urdu, Indonesian)
// holds an article and a short book as Markdown plus their metadata. This
// runs them through the real services, the same calls production makes:
//   Pandoc /master        -> article.xml (JATS 1.3) and book.xml (BITS 2.1)
//   xmlvalidate /validate -> *.validation.json (incl. the official DTDs)
//   convertToLatex        -> *.tex (the worker's own preamble and request)
//   LaTeX /compile        -> *.pdf (reference copy) and *.pdf.json (fingerprint)
// and compares every output, plus the tool versions that produced them
// (expected/tools.json), with the approved copies in ./expected.
//
//   pnpm test:golden      check; fails on any difference
//   pnpm golden:approve   rewrite ./expected from this run
//
// Approving means committing the changed files in ./expected, so every change
// to a golden output is visible and reviewed in its pull request. On a
// failed check the outputs of the run are left in ./actual for comparison.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { builtinTool } from '@pubflow/types'
import { convertToLatex } from '../../src/lib/latex-source.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const SETS = join(HERE, 'languages')
const EXPECTED = join(HERE, 'expected')
const ACTUAL = join(HERE, 'actual')
const APPROVE = process.env.GOLDEN_APPROVE === '1'
const PYTHON = process.env.PYTHON ?? 'python'

const PANDOC = process.env.PANDOC_SERVICE_URL ?? 'http://localhost:4000'
const LATEX = process.env.LATEX_SERVICE_URL ?? 'http://localhost:5001'
const XMLVALIDATE = process.env.XMLVALIDATE_SERVICE_URL ?? 'http://localhost:4300'

if (APPROVE && process.env.CI) throw new Error('Golden files are approved locally and committed, never rewritten in CI')

interface LanguageSet {
  language: string; name: string; script: string; direction: 'ltr' | 'rtl'
  article: Record<string, unknown>; book: Record<string, unknown>
}

const languages = readdirSync(SETS).sort()
const differences: string[] = []

/** Text files are compared with normalised line endings (a Windows checkout
 *  may turn LF into CRLF). */
const norm = (s: string) => s.replace(/\r\n/g, '\n')

function record(rel: string, content: string) {
  const want = join(EXPECTED, rel)
  if (APPROVE) {
    mkdirSync(dirname(want), { recursive: true })
    writeFileSync(want, content)
    return
  }
  const got = join(ACTUAL, rel)
  mkdirSync(dirname(got), { recursive: true })
  writeFileSync(got, content)
  if (!existsSync(want)) differences.push(`${rel}: no approved golden file`)
  else if (norm(readFileSync(want, 'utf-8')) !== norm(content)) differences.push(`${rel}: differs from the approved golden file`)
}

const json = (v: unknown) => JSON.stringify(v, null, 2) + '\n'

async function post<T>(url: string, body: unknown): Promise<T> {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  if (!res.ok) {
    // A compiler log's error is at its end.
    const text = await res.text()
    let detail = text
    try { const b = JSON.parse(text) as { error?: string; log?: string }; detail = [b.error, b.log?.slice(-3000)].filter(Boolean).join('\n') } catch { /* not JSON */ }
    throw new Error(`${url} ${res.status}: ${detail}`)
  }
  return res.json() as Promise<T>
}

async function health(url: string): Promise<Record<string, unknown>> {
  const res = await fetch(`${url}/health`).catch(() => null)
  if (!res?.ok) throw new Error(`${url} is not running — start pandoc, latex and xmlvalidate (pnpm docker:dev:tools)`)
  return res.json() as Promise<Record<string, unknown>>
}

function python(args: string[]): string {
  const r = spawnSync(PYTHON, [join(HERE, 'pdf_fingerprint.py'), ...args], { encoding: 'utf-8' })
  if (r.status !== 0) throw new Error(`pdf_fingerprint.py failed (is PyMuPDF installed?): ${r.stderr || r.error}`)
  return r.stdout
}

type MasterReply = { xml: string; media: Record<string, string>; notes: string[]; warnings: string[] }
type Check = { level: string; code: string; message: string }

beforeAll(async () => {
  if (!APPROVE) rmSync(ACTUAL, { recursive: true, force: true })
  const [pandoc, latex, xml] = await Promise.all([health(PANDOC), health(LATEX), health(XMLVALIDATE)])
  // A newer Pandoc, TeX Live, font package, DTD set or PDF reader changes
  // outputs, so a version change alone fails the check until approved.
  record('tools.json', json({
    'content-master': builtinTool('content-master')?.version,
    pandoc: pandoc['pandoc'],
    latex: latex['versions'] ?? null,
    xmlvalidate: { dtds: xml['dtds'] ?? null, lxml: xml['lxml'] ?? null },
    fingerprint: JSON.parse(python(['--version'])),
  }))
})

afterAll(() => {
  if (APPROVE) rmSync(ACTUAL, { recursive: true, force: true })
})

describe.each(languages)('language set %s', (code) => {
  const set = JSON.parse(readFileSync(join(SETS, code, 'set.json'), 'utf-8')) as LanguageSet

  describe.each([
    { name: 'article', kind: 'jats', file: 'article.md', validate: 'jats', documentClass: 'article' },
    { name: 'book', kind: 'book', file: 'book.md', validate: 'bits', documentClass: 'book' },
  ] as const)('$name', ({ name, kind, file, validate, documentClass }) => {
    it('matches its golden JATS/BITS, validation, LaTeX and PDF', async () => {
      const source = readFileSync(join(SETS, code, file))
      const master = await post<MasterReply>(`${PANDOC}/master`, {
        kind, inputFormat: 'markdown', content: source.toString('base64'), meta: set[name], jatsFlavour: 'archiving',
      })
      record(`${code}/${name}.xml`, master.xml)

      const v = await post<{ status: string; checks: Check[] }>(`${XMLVALIDATE}/validate`, {
        kind: validate, content: Buffer.from(master.xml).toString('base64'),
      })
      record(`${code}/${name}.validation.json`, json({
        status: v.status, notes: master.notes, warnings: master.warnings,
        checks: v.checks.map(c => ({ level: c.level, code: c.code, message: c.message })),
      }))

      const latex = await convertToLatex(Buffer.from(master.xml), validate, documentClass, null, master.media)
      record(`${code}/${name}.tex`, latex.source)

      const compiled = await post<{ pdf: string; warnings?: string[]; metadata?: Record<string, unknown> }>(`${LATEX}/compile`, {
        source: latex.source, engine: 'lualatex', passes: 2, resources: { ...master.media, ...latex.media },
      })
      const pdf = Buffer.from(compiled.pdf, 'base64')
      const tmp = join(tmpdir(), `pubflow-golden-${code}-${name}-${process.pid}.pdf`)
      writeFileSync(tmp, pdf)
      try {
        const fingerprint = JSON.parse(python([tmp]))
        const fpJson = json({ warnings: compiled.warnings ?? [], ...fingerprint })
        // The reference PDF is replaced only when what it is compared on
        // changed, so approving does not churn identical-looking PDFs.
        const fpPath = join(EXPECTED, code, `${name}.pdf.json`)
        const changed = !existsSync(fpPath) || norm(readFileSync(fpPath, 'utf-8')) !== fpJson
        record(`${code}/${name}.pdf.json`, fpJson)
        if (APPROVE && changed) writeFileSync(join(EXPECTED, code, `${name}.pdf`), pdf)
        if (!APPROVE) writeFileSync(join(ACTUAL, code, `${name}.pdf`), pdf)
      } finally {
        rmSync(tmp, { force: true })
      }

      // The master itself must stay valid against the official DTD, golden
      // or not: an approved file is never an invalid one.
      expect(v.checks.filter(c => ['dtd-invalid', 'dtd-error', 'dtd-unavailable'].includes(c.code))).toEqual([])
      expect(master.xml).toContain(`xml:lang="${set.language}"`)
    }, 600_000)
  })
})

describe('golden files', () => {
  it('match the approved copies (run pnpm golden:approve and commit the changes to approve)', () => {
    if (APPROVE) return
    const known = new Set([...languages, 'tools.json'])
    const stale = existsSync(EXPECTED) ? readdirSync(EXPECTED).filter(f => !known.has(f)) : []
    expect([...differences, ...stale.map(f => `${f}: approved golden with no language set`)]).toEqual([])
  })
})
