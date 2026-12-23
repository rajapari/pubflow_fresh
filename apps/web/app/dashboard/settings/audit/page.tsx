'use client'

// Audit trail (X7): every change a person made and every job a tool ran in
// this organisation, newest first. Open from an article with
// ?submissionId=… to see how that article (and its PDFs) came to be.
import React, { useState } from 'react'
import Link from 'next/link'
import { useSearchParams } from 'next/navigation'
import { Download, User, Cpu } from 'lucide-react'
import { toast } from 'sonner'
import { isAuditViewer } from '@pubflow/types'
import { trpc } from '@/lib/trpc-client'
import { useAuth } from '@/hooks/useAuth'
import { Button } from '@/components/ui/Form'
import { ROLE_LABELS } from '@/lib/utils'

/** "submission.makeDecision" → "Submission: make decision". */
function actionLabel(action: string): string {
  if (action === 'job') return 'Ran'
  const [area, verb] = action.split('.')
  const words = (s = '') => s.replace(/([A-Z])/g, ' $1').toLowerCase().trim()
  return verb ? `${words(area).replace(/^./, c => c.toUpperCase())}: ${words(verb)}` : words(area)
}

function brief(obj: unknown): string {
  if (!obj || typeof obj !== 'object') return ''
  return Object.entries(obj as Record<string, unknown>)
    .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(', ') : String(v)}`)
    .join(' · ')
}

export default function AuditLogPage() {
  const { user } = useAuth()
  const params = useSearchParams()
  const submissionId = params.get('submissionId') ?? undefined
  const [search, setSearch] = useState('')
  const [applied, setApplied] = useState('')
  const [actorType, setActorType] = useState<'' | 'USER' | 'TOOL'>('')
  const [failedOnly, setFailedOnly] = useState(false)
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const canView = !!user && isAuditViewer(user.role)

  const filters = {
    submissionId,
    actorType: actorType || undefined,
    failedOnly: failedOnly || undefined,
    search: applied || undefined,
    from: from ? new Date(`${from}T00:00:00`) : undefined,
    to: to ? new Date(`${to}T23:59:59.999`) : undefined,
  }
  const listQ = trpc.audit.list.useInfiniteQuery(
    { ...filters, limit: 50 },
    { enabled: canView, getNextPageParam: last => last.nextCursor ?? undefined },
  )
  const exportM = trpc.audit.exportCsv.useMutation()

  if (user && !canView) {
    return <p className="py-8 text-sm text-gray-500">The audit log is for organisation admins and the editor-in-chief.</p>
  }

  const events = listQ.data?.pages.flatMap(p => p.events) ?? []

  const download = async () => {
    try {
      const r = await exportM.mutateAsync(filters)
      const url = URL.createObjectURL(new Blob([r.csv], { type: 'text/csv;charset=utf-8' }))
      const a = document.createElement('a')
      a.href = url
      a.download = `audit-log-${new Date().toISOString().slice(0, 10)}.csv`
      a.click()
      URL.revokeObjectURL(url)
      if (r.truncated) toast.warning(`Only the first ${r.rows.toLocaleString()} events were exported. Narrow the dates to get the rest.`)
      else toast.success(`${r.rows.toLocaleString()} events exported`)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not export')
    }
  }

  return (
    <div className="max-w-6xl space-y-5">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold text-gray-900">Audit log</h1>
          <p className="mt-1 text-sm text-gray-500">
            Every change made by a person and every job run by a tool, with the tool&apos;s version.
            {submissionId && <> Showing one article. <Link href="/dashboard/settings/audit" className="text-brand-600 hover:underline">Show everything</Link></>}
          </p>
        </div>
        <Button variant="secondary" onClick={download} loading={exportM.isPending}><Download size={14} /> Export CSV</Button>
      </div>

      <form className="flex flex-wrap items-end gap-3 rounded-xl border border-gray-200 bg-white p-4"
        onSubmit={e => { e.preventDefault(); setApplied(search.trim()) }}>
        <label className="text-xs font-medium text-gray-700">
          Search
          <input value={search} onChange={e => setSearch(e.target.value)} placeholder="Action, email, tool or error"
            className="mt-1 block w-60 rounded-lg border border-gray-300 px-3 py-1.5 text-sm font-normal focus:outline-none focus:ring-2 focus:ring-brand-500" />
        </label>
        <label className="text-xs font-medium text-gray-700">
          Done by
          <select value={actorType} onChange={e => setActorType(e.target.value as '' | 'USER' | 'TOOL')}
            className="mt-1 block rounded-lg border border-gray-300 px-3 py-1.5 text-sm font-normal focus:outline-none focus:ring-2 focus:ring-brand-500">
            <option value="">People and tools</option>
            <option value="USER">People</option>
            <option value="TOOL">Tools</option>
          </select>
        </label>
        <label className="text-xs font-medium text-gray-700">
          From
          <input type="date" value={from} onChange={e => setFrom(e.target.value)}
            className="mt-1 block rounded-lg border border-gray-300 px-3 py-1.5 text-sm font-normal" />
        </label>
        <label className="text-xs font-medium text-gray-700">
          To
          <input type="date" value={to} onChange={e => setTo(e.target.value)}
            className="mt-1 block rounded-lg border border-gray-300 px-3 py-1.5 text-sm font-normal" />
        </label>
        <label className="flex items-center gap-2 pb-2 text-xs font-medium text-gray-700">
          <input type="checkbox" checked={failedOnly} onChange={e => setFailedOnly(e.target.checked)} /> Failed or refused only
        </label>
        <Button type="submit" size="sm">Search</Button>
      </form>

      {listQ.error && <p className="text-sm text-red-600">{listQ.error.message}</p>}

      <div className="overflow-x-auto rounded-xl border border-gray-200 bg-white">
        <table className="w-full text-left text-sm">
          <thead className="border-b border-gray-200 bg-gray-50 text-xs uppercase tracking-wide text-gray-500">
            <tr>
              <th className="px-4 py-2.5 font-medium">When</th>
              <th className="px-4 py-2.5 font-medium">Who or what</th>
              <th className="px-4 py-2.5 font-medium">Action</th>
              <th className="px-4 py-2.5 font-medium">Article</th>
              <th className="px-4 py-2.5 font-medium">Details</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {events.map(e => (
              <tr key={e.id} className={e.ok ? '' : 'bg-red-50/50'}>
                <td className="whitespace-nowrap px-4 py-2.5 text-xs text-gray-500">{new Date(e.createdAt).toLocaleString()}</td>
                <td className="px-4 py-2.5">
                  {e.actorType === 'USER' ? (
                    <span className="flex items-center gap-1.5">
                      <User size={13} className="shrink-0 text-gray-400" />
                      <span>{e.actorEmail ?? 'Unknown person'}{e.actorRole && <span className="text-xs text-gray-500"> · {ROLE_LABELS[e.actorRole] ?? e.actorRole}</span>}</span>
                    </span>
                  ) : (
                    <span className="flex items-center gap-1.5">
                      <Cpu size={13} className="shrink-0 text-gray-400" />
                      <span className="font-mono text-xs">{e.tool}</span>
                      {e.toolVersion && <span className="text-xs text-gray-500">v{e.toolVersion}</span>}
                    </span>
                  )}
                </td>
                <td className="px-4 py-2.5">
                  {/* DEF-20: a job that failed doesn't read "Ran". */}
                  {e.action === 'job' && !e.ok ? 'Failed to run' : actionLabel(e.action)}
                  {!e.ok && <p className="text-xs text-red-700">{e.error ?? 'Failed'}</p>}
                </td>
                <td className="max-w-[16rem] px-4 py-2.5 text-xs">
                  {e.submissionId ? (
                    <Link href={`/dashboard/settings/audit?submissionId=${e.submissionId}`} className="line-clamp-2 text-brand-600 hover:underline" title="Show this article's history">
                      {e.submissionTitle ?? e.submissionId}
                    </Link>
                  ) : <span className="text-gray-400">—</span>}
                </td>
                <td className="max-w-[22rem] px-4 py-2.5 text-xs text-gray-500">
                  <span className="line-clamp-3 break-all">{[brief(e.details), brief(e.ids)].filter(Boolean).join(' · ')}</span>
                </td>
              </tr>
            ))}
            {!listQ.isLoading && events.length === 0 && (
              <tr><td colSpan={5} className="px-4 py-10 text-center text-sm text-gray-500">Nothing recorded for these filters.</td></tr>
            )}
          </tbody>
        </table>
      </div>
      {listQ.isLoading && <p className="text-sm text-gray-500">Loading…</p>}
      {listQ.hasNextPage && (
        <div className="flex justify-center">
          <Button variant="secondary" onClick={() => listQ.fetchNextPage()} loading={listQ.isFetchingNextPage}>Load older events</Button>
        </div>
      )}
    </div>
  )
}
