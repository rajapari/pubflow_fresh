'use client'

// What the copyediting bot found (CopyEdit.botReport): house-style edits from
// the AI pass and grammar/spelling from LanguageTool. Suggestions only; the
// bot never changes the manuscript.
import React from 'react'
import { toast } from 'sonner'
import { trpc } from '@/lib/trpc-client'
import { Button } from '@/components/ui/Form'
import { formatDate } from '@/lib/utils'

interface StyleEdit { location?: string; original: string; suggestion: string; rule?: string; severity?: string }
interface LanguageMatch { message: string; context?: string; replacements?: string[]; issueType?: string }
interface Report {
  status?: string; error?: string; manualLabel?: string; ranAt?: string
  ai?: { edits?: StyleEdit[]; skipped?: boolean; reason?: string; error?: string }
  languageTool?: { matchCount?: number; matches?: LanguageMatch[]; error?: string }
}

const PAGE = 20

function Group({ title, count, children }: { title: string; count: number; children: React.ReactNode[] }) {
  const [all, setAll] = React.useState(false)
  return (
    <div>
      <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-gray-500">{title} ({count})</p>
      <ul className="space-y-2">{all ? children : children.slice(0, PAGE)}</ul>
      {children.length > PAGE && (
        <button onClick={() => setAll(!all)} className="mt-2 text-xs font-medium text-brand-600 hover:underline">
          {all ? 'Show fewer' : `Show all ${children.length}`}
        </button>
      )}
    </div>
  )
}

export function StyleReport({ copyEditId, report, canRun, waiting, onQueued }: {
  copyEditId: string; report: unknown; canRun: boolean; waiting: boolean; onQueued: () => void
}) {
  const runM = trpc.copyEdit.runStyleBot.useMutation()
  const r = (report && typeof report === 'object' ? report : null) as Report | null
  // The AI occasionally lists a sentence it would leave as it is.
  const edits = (r?.ai?.edits ?? []).filter(e => e.original.trim() !== e.suggestion.trim())
  const required = edits.filter(e => e.severity === 'required')
  const matches = r?.languageTool?.matches ?? []

  async function run() {
    try {
      await runM.mutateAsync({ id: copyEditId })
      toast.success('Style check started')
      onQueued()
    } catch (e) { toast.error(e instanceof Error ? e.message : 'Could not start the style check') }
  }

  if (!r && !canRun) return null
  return (
    <section className="space-y-4 rounded-xl border border-gray-200 bg-white p-5" aria-label="Style check">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-gray-800">Style Check</h2>
          <p className="mt-0.5 text-xs text-gray-500">
            {r?.ranAt
              ? `${r.manualLabel ? `${r.manualLabel} · ` : ''}checked ${formatDate(r.ranAt)}. Suggestions only; nothing was changed in the manuscript.`
              : 'Not run yet.'}
          </p>
        </div>
        {canRun && (
          <Button size="sm" variant="secondary" onClick={run} loading={runM.isPending || waiting}>
            {waiting ? 'Checking…' : r ? 'Run again' : 'Run style check'}
          </Button>
        )}
      </div>

      {r?.status === 'error' && <p className="text-sm text-red-700">The style check could not finish. Run it again.</p>}
      {r?.ai?.error && <p className="text-xs text-amber-700">The house-style check could not run this time.</p>}
      {r?.ai?.skipped && <p className="text-xs text-gray-500">House-style check skipped: {r.ai.reason}.</p>}
      {r?.languageTool?.error && <p className="text-xs text-amber-700">The grammar and spelling check could not run this time.</p>}

      {edits.length > 0 && (
        <Group title={`House style${required.length ? `, ${required.length} required` : ''}`} count={edits.length}>
          {[...required, ...edits.filter(e => e.severity !== 'required')].map((e, i) => (
            <li key={i} className="rounded-lg border border-gray-200 px-3 py-2 text-sm">
              <p className="break-words">
                <del className="rounded bg-red-50 px-1 text-red-800">{e.original}</del>
                {' → '}
                <ins className="rounded bg-green-50 px-1 text-green-800 no-underline">{e.suggestion}</ins>
                {e.severity === 'required' && <span className="ml-2 rounded bg-amber-100 px-1.5 py-0.5 text-xs text-amber-800">Required</span>}
              </p>
              {e.rule && <p className="mt-1 text-xs text-gray-500">{e.rule}</p>}
              {e.location && e.location !== e.original && <p className="mt-0.5 break-words text-xs text-gray-400">…{e.location}…</p>}
            </li>
          ))}
        </Group>
      )}

      {matches.length > 0 && (
        <Group title="Grammar and spelling" count={r?.languageTool?.matchCount ?? matches.length}>
          {matches.map((m, i) => (
            <li key={i} className="rounded-lg border border-gray-200 px-3 py-2 text-sm">
              <p>{m.message}{m.replacements?.length ? <span className="text-green-800"> Try: {m.replacements.join(', ')}</span> : null}</p>
              {m.context && <p className="mt-0.5 break-words text-xs text-gray-400">{m.context}</p>}
            </li>
          ))}
        </Group>
      )}

      {(r?.status === 'done' || r?.status === 'partial') && !edits.length && !matches.length && !r.ai?.error && !r.languageTool?.error && (
        <p className="text-sm text-green-700">No style problems found.</p>
      )}
    </section>
  )
}
