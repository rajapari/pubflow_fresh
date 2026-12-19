'use client'

// Questions from the copy editor to the author. The same panel serves both
// sides: the copy editor sees suggestions to send, the author sees what was
// sent and answers it.
import React from 'react'
import { toast } from 'sonner'
import { trpc } from '@/lib/trpc-client'
import { Button } from '@/components/ui/Form'

type Query = {
  id: string; number: number | null; question: string; context: string | null
  status: 'SUGGESTED' | 'OPEN' | 'ANSWERED' | 'RESOLVED' | 'DISMISSED'; answer: string | null
}

const box = 'w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-brand-500'
const STATE: Record<string, [string, string]> = {
  OPEN: ['Waiting for an answer', 'bg-amber-100 text-amber-700'],
  ANSWERED: ['Answered', 'bg-green-100 text-green-700'],
  RESOLVED: ['Resolved', 'bg-gray-100 text-gray-600'],
}

function Sent({ q, side, run, busy }: { q: Query; side: string; run: Run; busy: boolean }) {
  const answerM = trpc.authorQuery.answer.useMutation()
  const resolveM = trpc.authorQuery.resolve.useMutation()
  const [editing, setEditing] = React.useState(false)
  const [answer, setAnswer] = React.useState(q.answer ?? '')
  const [label, tone] = STATE[q.status] ?? ['', '']
  const asking = side === 'author' && (q.status === 'OPEN' || editing)
  return (
    <li className="rounded-lg border border-gray-200 p-3 text-sm">
      <div className="flex items-start justify-between gap-3">
        <p className="font-medium text-gray-800">{q.number}. {q.question}</p>
        <span className={`shrink-0 rounded-full px-2 py-0.5 text-xs font-medium ${tone}`}>{label}</span>
      </div>
      {q.context && <p className="mt-1 break-words text-xs text-gray-500">“{q.context}”</p>}
      {!asking && q.answer && <p className="mt-2 whitespace-pre-wrap rounded bg-gray-50 p-2 text-gray-800">{q.answer}</p>}
      {asking && (
        <div className="mt-2 space-y-2">
          <textarea aria-label={`Answer to question ${q.number}`} rows={2} maxLength={5000} value={answer} onChange={e => setAnswer(e.target.value)} className={box} placeholder="Your answer" />
          <Button size="sm" loading={answerM.isPending} disabled={!answer.trim() || busy}
            onClick={() => run(async () => { await answerM.mutateAsync({ id: q.id, answer }); setEditing(false) }, 'Answer sent')}>
            Send answer
          </Button>
        </div>
      )}
      {side === 'author' && q.status === 'ANSWERED' && !editing && (
        <button className="mt-1 text-xs font-medium text-brand-600 hover:underline" onClick={() => setEditing(true)}>Change the answer</button>
      )}
      {side === 'desk' && (q.status === 'OPEN' || q.status === 'ANSWERED') && (
        <button disabled={busy} className="mt-1 text-xs font-medium text-brand-600 hover:underline disabled:opacity-50"
          onClick={() => run(() => resolveM.mutateAsync({ id: q.id }), 'Marked as resolved')}>Mark as resolved</button>
      )}
    </li>
  )
}

type Run = (work: () => Promise<unknown>, done: string) => Promise<void>

// `holdsPaper`: the paper is still at copyediting, waiting on these answers.
// Once it has moved on, the author isn't told it will (OBS-17).
export function AuthorQueries({ submissionId, copyEditId, holdsPaper }: { submissionId: string; copyEditId?: string; holdsPaper?: boolean }) {
  const listQ = trpc.authorQuery.list.useQuery({ submissionId }, { retry: false })
  const addM = trpc.authorQuery.add.useMutation()
  const editM = trpc.authorQuery.edit.useMutation()
  const sendM = trpc.authorQuery.send.useMutation()
  const dismissM = trpc.authorQuery.dismiss.useMutation()
  const suggestM = trpc.authorQuery.suggest.useMutation()
  const [picked, setPicked] = React.useState<Set<string>>(new Set())
  const [edits, setEdits] = React.useState<Record<string, string>>({})
  const [own, setOwn] = React.useState('')
  const [busy, setBusy] = React.useState(false)

  const run: Run = async (work, done) => {
    setBusy(true)
    try { await work(); toast.success(done) }
    catch (e) { toast.error(e instanceof Error ? e.message : 'That did not work') }
    await listQ.refetch()
    setBusy(false)
  }

  if (!listQ.data) return null
  const { side } = listQ.data
  const queries = listQ.data.queries as Query[]
  const suggested = queries.filter(q => q.status === 'SUGGESTED')
  const sent = queries.filter(q => q.status !== 'SUGGESTED')
  const waiting = sent.filter(q => q.status === 'OPEN').length
  if (side !== 'desk' && !sent.length) return null
  // Staff see an empty panel only where they can do something with it.
  if (side === 'desk' && !queries.length && !copyEditId) return null

  async function sendPicked() {
    const ids = suggested.filter(q => picked.has(q.id)).map(q => q.id)
    await run(async () => {
      for (const id of ids) {
        const question = edits[id]?.trim()
        if (question && question !== suggested.find(q => q.id === id)?.question) await editM.mutateAsync({ id, question })
      }
      await sendM.mutateAsync({ submissionId, ids })
      setPicked(new Set())
    }, ids.length === 1 ? 'Question sent to the author' : `${ids.length} questions sent to the author`)
  }

  return (
    <section id="queries" aria-label="Author queries" className="space-y-4 rounded-xl border border-gray-200 bg-white p-5">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-gray-800">{side === 'author' ? 'Questions from the copy editor' : 'Author Queries'}</h2>
          <p className="mt-0.5 text-xs text-gray-500">
            {side === 'author'
              ? waiting ? `${waiting} still to answer.${holdsPaper ? ' Your paper moves on once these are settled.' : ''}` : 'All answered. Thank you.'
              : 'Questions for the author. Only the ones you send reach them.'}
          </p>
        </div>
        {side === 'desk' && copyEditId && (
          <Button size="sm" variant="secondary" disabled={busy}
            onClick={() => run(() => suggestM.mutateAsync({ copyEditId }), 'Looking for questions. Refresh in a minute to see them.')}>Suggest again</Button>
        )}
      </div>

      {suggested.length > 0 && (
        <div className="space-y-2">
          <p className="text-xs font-semibold uppercase tracking-wide text-gray-500">Not sent yet ({suggested.length})</p>
          <ul className="space-y-2">
            {suggested.map(q => (
              <li key={q.id} className="flex items-start gap-2 rounded-lg border border-gray-200 p-3 text-sm">
                <input type="checkbox" className="mt-2" aria-label={`Send: ${q.question}`} checked={picked.has(q.id)}
                  onChange={e => setPicked(p => { const n = new Set(p); if (e.target.checked) n.add(q.id); else n.delete(q.id); return n })} />
                <div className="min-w-0 flex-1">
                  <textarea aria-label="Question" rows={2} maxLength={2000} className={box} value={edits[q.id] ?? q.question}
                    onChange={e => setEdits(x => ({ ...x, [q.id]: e.target.value }))} />
                  {q.context && <p className="mt-1 break-words text-xs text-gray-500">“{q.context}”</p>}
                </div>
                <button disabled={busy} className="text-xs text-gray-500 hover:text-red-600 disabled:opacity-50"
                  onClick={() => run(() => dismissM.mutateAsync({ id: q.id }), 'Dismissed')}>Dismiss</button>
              </li>
            ))}
          </ul>
          <Button size="sm" disabled={busy || !suggested.some(q => picked.has(q.id))} loading={sendM.isPending} onClick={sendPicked}>Send to the author</Button>
        </div>
      )}

      {side === 'desk' && (
        <div className="flex items-end gap-2">
          <textarea aria-label="Your own question" rows={1} maxLength={2000} className={box} value={own} onChange={e => setOwn(e.target.value)} placeholder="Add a question of your own" />
          <Button size="sm" variant="secondary" disabled={busy || own.trim().length < 5}
            onClick={() => run(async () => { const q = await addM.mutateAsync({ submissionId, question: own }); setPicked(p => new Set(p).add(q.id)); setOwn('') }, 'Added')}>Add</Button>
        </div>
      )}

      {sent.length > 0 && <ul className="space-y-2">{sent.map(q => <Sent key={q.id} q={q} side={side} run={run} busy={busy} />)}</ul>}
    </section>
  )
}
