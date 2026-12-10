// ── Page-layout and accessibility checks ─────────────────
// Advice on a finished output, from services/preflight /layout and
// /accessibility. Written to Output.layoutReport / .accessibilityReport.
// Unlike preflight they never hold a paper back.
import type { Job, Queue } from 'bullmq'
import type { Prisma } from '@pubflow/db'
import { OutputCheckJobSchema } from '@pubflow/types'
import { prisma } from '../lib/prisma.js'
import { downloadFromMinio } from '../lib/storage.js'

export interface OutputCheck { id: string; label: string; status: 'pass' | 'warn'; detail: string }
export type CheckedKind = 'pdf' | 'html' | 'epub'

/** What LaTeX itself complained about on its last pass. */
export function compileChecks(logs: string): OutputCheck[] {
  const last = logs.slice(Math.max(0, logs.lastIndexOf('\nPass ')))
  // TeX breaks its log lines at 79 characters, sometimes inside a key.
  const text = last.replace(/([^\n]{79})\r?\n/g, '$1')
  const keys = (re: RegExp) => [...new Set([...text.matchAll(re)].map(m => m[1]!))]
  const list = (k: string[]) => k.slice(0, 6).join(', ') + (k.length > 6 ? ` and ${k.length - 6} more` : '')
  const checks: OutputCheck[] = []

  // Under 5pt (about 2 mm) nobody sees it.
  const wide = [...text.matchAll(/Overfull \\hbox \((\d+(?:\.\d+)?)pt too wide\)/g)].map(m => Number(m[1])).filter(pt => pt >= 5)
  if (wide.length)
    checks.push({ id: 'latex_overfull', label: 'Lines too wide', status: 'warn', detail: `LaTeX could not fit ${wide.length} line${wide.length > 1 ? 's' : ''}; the worst is ${(Math.max(...wide) * 0.3515).toFixed(0)} mm too wide` })
  const cites = keys(/Citation [`']([^']+)'[^\n]*undefined/g)
  if (cites.length) checks.push({ id: 'latex_citations', label: 'Missing references', status: 'warn', detail: `Cited but not in the reference list: ${list(cites)}` })
  const refs = keys(/Reference [`']([^']+)'[^\n]*undefined/g)
  if (refs.length) checks.push({ id: 'latex_references', label: 'Broken cross-references', status: 'warn', detail: `Nothing is labelled: ${list(refs)}` })
  const labels = keys(/Label [`']([^']+)' multiply defined/g)
  if (labels.length) checks.push({ id: 'latex_labels', label: 'Repeated labels', status: 'warn', detail: `Used more than once: ${list(labels)}` })
  if (/Float too large for page/.test(text))
    checks.push({ id: 'latex_floats', label: 'Figures and tables', status: 'warn', detail: 'A figure or table is too large for its page' })
  return checks
}

/** Queues the checks an output of this kind gets. */
export async function queueOutputChecks(
  queue: Pick<Queue, 'add'>,
  o: { submissionId: string; outputId: string; inputMinioKey: string; kind: CheckedKind; compileLog?: string },
): Promise<void> {
  const { compileLog, ...base } = o
  if (o.kind === 'pdf') await queue.add('layout', { ...base, type: 'LAYOUT', compile: compileChecks(compileLog ?? '') })
  await queue.add('accessibility', { ...base, type: 'ACCESSIBILITY' })
}

export async function outputCheckProcessor(job: Job) {
  const d = OutputCheckJobSchema.parse(job.data)
  const layout = d.type === 'LAYOUT'
  // updateMany: the output may have been deleted while the job waited.
  const save = (report: object) => prisma.output.updateMany({
    where: { id: d.outputId },
    data: { [layout ? 'layoutReport' : 'accessibilityReport']: { ...report, ranAt: new Date().toISOString() } as Prisma.InputJsonValue },
  })
  try {
    const content = (await downloadFromMinio(d.inputMinioKey)).toString('base64')
    const res = await fetch(`${process.env.PREFLIGHT_SERVICE_URL ?? 'http://localhost:4200'}/${layout ? 'layout' : 'accessibility'}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(layout ? { pdf: content } : { file: content, kind: d.kind }),
    })
    if (!res.ok) throw new Error(await res.text())
    const { report } = await res.json() as { report: { status: 'pass' | 'warn'; checks: OutputCheck[]; pages?: number } }
    const checks = layout ? [...d.compile, ...report.checks] : report.checks
    const full = { ...report, checks, status: checks.some(c => c.status === 'warn') ? 'warn' : 'pass' }
    await save(full)
    return full
  } catch (err) {
    await save({ status: 'error', checks: [], error: String(err) })
    throw err
  }
}
