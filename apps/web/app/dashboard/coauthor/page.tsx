'use client'

// Papers that list you as a co-author: read them, download the manuscript,
// and confirm or decline that you are an author.
import { useState } from 'react'
import Link from 'next/link'
import { toast } from 'sonner'
import { trpc } from '@/lib/trpc-client'
import { StatusBadge } from '@/components/ui/StatusBadge'
import { Button } from '@/components/ui/Form'
import { formatDate, labelFor } from '@/lib/utils'

const RESPONSE_STYLE: Record<string, string> = {
  CONFIRMED: 'bg-green-100 text-green-700', DECLINED: 'bg-red-100 text-red-700',
}

type Access = 'VIEW' | 'EDIT' | null

function OpenPaper({ id, access }: { id: string; access: Access }) {
  if (!access) return null
  return (
    <Link href={`/dashboard/submissions/${id}`} className="inline-block text-sm font-medium text-brand-600 hover:underline">
      {access === 'EDIT' ? 'Open and edit this paper →' : 'Open this paper →'}
    </Link>
  )
}

function Paper({ id, access, onChange }: { id: string; access: Access; onChange: () => void }) {
  const q = trpc.coauthor.byId.useQuery({ submissionId: id })
  const respondM = trpc.coauthor.respond.useMutation()
  const downloadQ = trpc.submission.getManuscriptDownloadUrl.useQuery({ submissionId: id }, { enabled: false })
  const [note, setNote] = useState('')

  if (q.isLoading) return <p className="px-5 py-4 text-sm text-gray-400">Loading…</p>
  if (!q.data) return <p className="px-5 py-4 text-sm text-red-600">Could not load this paper</p>
  const p = q.data

  async function respond(decision: 'CONFIRMED' | 'DECLINED') {
    try {
      await respondM.mutateAsync({ submissionId: id, decision, note: note.trim() || undefined })
      toast.success(decision === 'CONFIRMED' ? 'Authorship confirmed' : 'Authorship declined')
      setNote('')
      await q.refetch(); onChange()
    } catch (e) { toast.error(e instanceof Error ? e.message : 'Could not save your answer') }
  }

  async function download() {
    const r = await downloadQ.refetch()
    if (r.data?.url) window.open(r.data.url, '_blank')
    else toast.error('No manuscript to download yet')
  }

  return (
    <div className="space-y-3 px-5 py-4 bg-gray-50">
      <OpenPaper id={id} access={access} />
      {p.abstract && <p className="text-sm text-gray-700 whitespace-pre-line">{p.abstract}</p>}
      <p className="text-xs text-gray-500">
        Submitted by {p.author.firstName} {p.author.lastName}{p.author.affiliation ? ` (${p.author.affiliation})` : ''}.
        {' '}Authors: {[`${p.author.firstName ?? ''} ${p.author.lastName ?? ''}`.trim(), ...p.coAuthors.map(c => c.name)].filter(Boolean).join(', ')}
      </p>
      {p.manuscripts[0] && (
        <Button size="sm" variant="secondary" onClick={download} loading={downloadQ.isFetching}>
          Download manuscript (v{p.manuscripts[0].version})
        </Button>
      )}
      <div className="space-y-2 border-t border-gray-200 pt-3">
        <label className="block text-xs font-medium text-gray-700">
          Note to the editors {p.myResponse?.response !== 'DECLINED' && '(needed if you decline)'}
        </label>
        <textarea value={note} onChange={e => setNote(e.target.value)} maxLength={2000} rows={2}
          className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-brand-500" />
        <div className="flex gap-2">
          <Button size="sm" onClick={() => respond('CONFIRMED')} loading={respondM.isPending}>I am an author of this paper</Button>
          <Button size="sm" variant="secondary" onClick={() => respond('DECLINED')} disabled={respondM.isPending}>I am not an author</Button>
        </div>
      </div>
    </div>
  )
}

export default function CoAuthorPage() {
  const q = trpc.coauthor.mine.useQuery()
  const [open, setOpen] = useState<string | null>(null)
  const rows = q.data ?? []

  return (
    <div className="space-y-5 max-w-4xl">
      <div>
        <h1 className="text-2xl font-semibold text-gray-900">Co-authored papers</h1>
        <p className="mt-1 text-sm text-gray-500">
          Papers whose submitting author listed you as a co-author. Please confirm that you are an author, or tell the editors if you are not.
        </p>
      </div>
      <div className="rounded-xl border border-gray-200 bg-white overflow-hidden">
        {q.isLoading ? (
          <p className="py-12 text-center text-sm text-gray-400">Loading…</p>
        ) : rows.length === 0 ? (
          <p className="py-12 text-center text-sm text-gray-400">No paper lists you as a co-author.</p>
        ) : (
          <ul className="divide-y divide-gray-100">
            {rows.map(r => (
              <li key={r.id}>
                <button onClick={() => setOpen(open === r.id ? null : r.id)}
                  className="flex w-full items-center justify-between gap-3 px-5 py-3 text-left hover:bg-gray-50">
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium text-gray-900">{r.title}</p>
                    <p className="text-xs text-gray-400">
                      {r.publication.title} · {r.author.firstName} {r.author.lastName}
                      {r.submittedAt ? ` · submitted ${formatDate(r.submittedAt)}` : ''}
                      {r.myAccess ? ` · you can ${r.myAccess === 'EDIT' ? 'edit' : 'view'}` : ''}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <StatusBadge status={r.status} />
                    {(r.status !== 'DRAFT' || r.myResponse) && (
                      <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${RESPONSE_STYLE[r.myResponse?.response ?? ''] ?? 'bg-amber-100 text-amber-700'}`}>
                        {r.myResponse ? labelFor(r.myResponse.response) : 'Please respond'}
                      </span>
                    )}
                  </div>
                </button>
                {open === r.id && r.status === 'DRAFT' && (
                  <div className="bg-gray-50 px-5 py-4"><OpenPaper id={r.id} access={r.myAccess} /></div>
                )}
                {open === r.id && r.status !== 'DRAFT' && <Paper id={r.id} access={r.myAccess} onChange={() => { void q.refetch() }} />}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}
