'use client'

// The reference list in the journal's style (CopyEdit.referenceStyle), for
// the copy editor to paste into the manuscript.
import React from 'react'
import { toast } from 'sonner'
import { trpc } from '@/lib/trpc-client'
import { Button } from '@/components/ui/Form'
import { reportState } from '@/lib/bot-report'
import { formatDate } from '@/lib/utils'

interface Run { text: string; italic?: boolean; bold?: boolean; sup?: boolean; sub?: boolean }
interface Item { n: number; original: string; source: 'record' | 'ai' | null; runs?: Run[]; note?: string }
interface Report {
  status: string; style?: string; numbered?: boolean; order?: number[]; items?: Item[]; notDone?: number; ranAt?: string
}

function Runs({ runs }: { runs: Run[] }) {
  return <>{runs.map((r, i) => {
    let el: React.ReactNode = r.text
    if (r.italic) el = <em>{el}</em>
    if (r.bold) el = <strong>{el}</strong>
    if (r.sup) el = <sup>{el}</sup>
    if (r.sub) el = <sub>{el}</sub>
    return <React.Fragment key={i}>{el}</React.Fragment>
  })}</>
}

export function StyledReferences({ copyEditId, report, canRun, waiting, onQueued }: {
  copyEditId: string; report: unknown; canRun: boolean; waiting: boolean; onQueued: () => void
}) {
  const runM = trpc.copyEdit.styleReferences.useMutation()
  const listRef = React.useRef<HTMLDivElement>(null)
  const r = (report && typeof report === 'object' ? report : null) as Report | null
  const byN = new Map((r?.items ?? []).map(i => [i.n, i]))
  const items = (r?.order ?? []).flatMap(n => byN.get(n) ?? [])
  const toCheck = items.filter(i => i.source !== 'record' || i.note)
  if (!r && !canRun) return null

  async function run() {
    try {
      await runM.mutateAsync({ id: copyEditId })
      toast.success('Formatting the references')
      onQueued()
    } catch (e) { toast.error(e instanceof Error ? e.message : 'Could not start') }
  }

  // Copies with italics, so it pastes into Word as it looks here.
  async function copy() {
    const el = listRef.current
    if (!el) return
    const clone = el.cloneNode(true) as HTMLElement
    clone.querySelectorAll('[data-note]').forEach(n => n.remove())
    try {
      await navigator.clipboard.write([new ClipboardItem({
        'text/html': new Blob([clone.innerHTML], { type: 'text/html' }),
        'text/plain': new Blob([[...clone.querySelectorAll('p')].map(p => p.textContent ?? '').join('\n')], { type: 'text/plain' }),
      })])
      toast.success('Copied')
    } catch { toast.error('Copying was blocked. Select the list and copy it instead.') }
  }

  const state = reportState(r)
  return (
    <section className="space-y-3 rounded-xl border border-gray-200 bg-white p-5" aria-label="References in journal style">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-gray-800">References in Journal Style</h2>
          <p className="mt-0.5 text-xs text-gray-500">
            {r?.ranAt ? `${r.style ? `${r.style} · ` : ''}done ${formatDate(r.ranAt)}. Paste these over the list in the manuscript; nothing was changed in the file.` : 'Not run yet.'}
          </p>
        </div>
        <div className="flex shrink-0 gap-2">
          {items.length > 0 && <Button size="sm" variant="secondary" onClick={copy}>Copy list</Button>}
          {canRun && <Button size="sm" variant="secondary" onClick={run} loading={runM.isPending || waiting}>{waiting ? 'Working…' : r ? 'Run again' : 'Format references'}</Button>}
        </div>
      </div>
      {r && !items.length && <p className="text-sm text-gray-600">{state?.reason ?? state?.label}</p>}
      {items.length > 0 && (
        <>
          <p className="text-xs text-gray-600">
            {toCheck.length ? `${toCheck.length} of ${items.length} need checking by hand, marked below.` : `All ${items.length} were set from the publishers' records.`}
            {r?.notDone ? ` The last ${r.notDone} were not done.` : ''}
          </p>
          <div ref={listRef} className="max-h-96 space-y-2 overflow-y-auto rounded-lg border border-gray-100 p-3 text-sm text-gray-800">
            {items.map(i => (
              <div key={i.n}>
                <p className="break-words">{r?.numbered ? `${i.n}. ` : ''}{i.runs ? <Runs runs={i.runs} /> : i.original}</p>
                {i.source !== 'record' && (
                  <span data-note className="block text-xs text-amber-700">
                    {i.source === 'ai' ? 'Arranged by AI from the author’s words. ' : 'Left as the author wrote it. '}{i.note}
                  </span>
                )}
                {i.source === 'record' && i.note && <span data-note className="block text-xs text-red-600">{i.note}</span>}
              </div>
            ))}
          </div>
        </>
      )}
    </section>
  )
}
