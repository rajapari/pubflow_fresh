'use client'

// What tools found on one article (X2), in the contract's shape: the
// suggestions, the confidence and the version that ran. Suggestions are for
// people to accept or not; nothing here changes the manuscript.
import React, { useState } from 'react'
import { trpc } from '@/lib/trpc-client'

type Suggestion = { location: string; original?: string; suggestion: string; rule?: string; severity: 'required' | 'recommended' | 'info' }

const SEVERITY: Record<Suggestion['severity'], string> = {
  required: 'bg-red-50 text-red-700', recommended: 'bg-amber-50 text-amber-800', info: 'bg-gray-50 text-gray-600',
}
const SHOWN = 20

export function ToolRuns({ submissionId }: { submissionId: string }) {
  const q = trpc.tool.runs.useQuery({ submissionId })
  const [open, setOpen] = useState<string | null>(null)
  const [all, setAll] = useState(false)
  const runs = q.data ?? []
  if (q.isLoading || q.error || runs.length === 0) return null

  return (
    <div className="rounded-xl border border-gray-200 bg-white p-5">
      <h3 className="text-sm font-semibold text-gray-900">Tool results</h3>
      <p className="mt-0.5 text-xs text-gray-500">Suggestions from the tools switched on for this journal. Nothing is applied automatically.</p>
      <ul className="mt-3 divide-y divide-gray-100">
        {runs.map(r => {
          const sug = (Array.isArray(r.suggestions) ? r.suggestions : []) as Suggestion[]
          const expanded = open === r.id
          return (
            <li key={r.id} className="py-2.5 text-sm">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <span className="font-medium text-gray-800">{r.toolName}</span>
                <span className="text-xs text-gray-500">{r.vendor} · v{r.toolVersion}</span>
                {r.status === 'DONE' && <span className="rounded-full bg-green-100 px-2 py-0.5 text-xs font-medium text-green-800">{sug.length} suggestion{sug.length === 1 ? '' : 's'}</span>}
                {r.status === 'FAILED' && <span className="rounded-full bg-red-100 px-2 py-0.5 text-xs font-medium text-red-800">Failed</span>}
                {r.status === 'RUNNING' && <span className="rounded-full bg-gray-100 px-2 py-0.5 text-xs font-medium text-gray-700">Running</span>}
                {r.confidence != null && <span className="text-xs text-gray-500" title="How sure the tool is about this run as a whole">Confidence {Math.round(r.confidence * 100)}%</span>}
                <span className="text-xs text-gray-400">{new Date(r.createdAt).toLocaleString()}</span>
                {sug.length > 0 && (
                  <button type="button" className="text-xs text-brand-600 hover:underline" onClick={() => { setOpen(expanded ? null : r.id); setAll(false) }}>
                    {expanded ? 'Hide' : 'Show suggestions'}
                  </button>
                )}
              </div>
              {r.error && <p className="mt-1 text-xs text-red-700">{r.error}</p>}
              {expanded && (
                <ol className="mt-2 space-y-1.5">
                  {(all ? sug : sug.slice(0, SHOWN)).map((s, i) => (
                    <li key={i} className="rounded-lg border border-gray-100 px-3 py-2 text-xs">
                      <span className={`mr-2 rounded px-1.5 py-0.5 font-medium ${SEVERITY[s.severity] ?? SEVERITY.info}`}>{s.severity}</span>
                      {s.original ? <><del className="text-red-700">{s.original}</del> → </> : null}
                      <span className="text-gray-900">{s.suggestion}</span>
                      {s.rule && <span className="ml-2 text-gray-400">{s.rule}</span>}
                      {s.location && <p className="mt-0.5 truncate text-gray-500" title={s.location}>{s.location}</p>}
                    </li>
                  ))}
                  {!all && sug.length > SHOWN && (
                    <li><button type="button" className="text-xs text-brand-600 hover:underline" onClick={() => setAll(true)}>Show all {sug.length}</button></li>
                  )}
                </ol>
              )}
            </li>
          )
        })}
      </ul>
    </div>
  )
}
