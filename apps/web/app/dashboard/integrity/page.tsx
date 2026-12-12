'use client'

// Research integrity: screening and similarity reports across every journal,
// and post-publication notices (correction, expression of concern,
// retraction) that appear on the public article page.
import { useState } from 'react'
import Link from 'next/link'
import { toast } from 'sonner'
import { trpc } from '@/lib/trpc-client'
import { StatusBadge } from '@/components/ui/StatusBadge'
import { Button } from '@/components/ui/Form'
import { useConfirm } from '@/components/ui/ConfirmDialog'
import { isForbidden, NoAccess } from '@/components/ui/NoAccess'
import { reportState } from '@/lib/bot-report'
import { formatDate, labelFor } from '@/lib/utils'

type NoticeType = 'CORRECTION' | 'EXPRESSION_OF_CONCERN' | 'RETRACTION'
const NOTICE_STYLE: Record<string, string> = {
  CORRECTION: 'bg-blue-100 text-blue-700',
  EXPRESSION_OF_CONCERN: 'bg-amber-100 text-amber-700',
  RETRACTION: 'bg-red-100 text-red-700',
}

const similarity = (r: any) => r?.score?.aggregatedScore

function NoticeForm({ onDone }: { onDone: () => void }) {
  const [search, setSearch] = useState('')
  const [submissionId, setSubmissionId] = useState('')
  const [type, setType] = useState<NoticeType>('CORRECTION')
  const [title, setTitle] = useState('')
  const [body, setBody] = useState('')
  const publishedQ = trpc.integrity.published.useQuery({ search: search || undefined })
  const createM = trpc.integrity.createNotice.useMutation()
  const { confirm, ConfirmDialog } = useConfirm()

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    const article = publishedQ.data?.find(a => a.id === submissionId)
    if (!(await confirm({
      title: `Publish this ${labelFor(type).toLowerCase()}?`,
      message: `"${title.trim()}" will appear on the public page of "${article?.title ?? 'this article'}". A notice is permanent: it can't be edited or removed. The authors and chief editors are emailed.`,
      confirmLabel: 'Publish notice',
      danger: true,
    }))) return
    try {
      await createM.mutateAsync({ submissionId, type, title: title.trim(), body: body.trim() })
      toast.success('Notice published on the article page')
      setTitle(''); setBody(''); setSubmissionId('')
      void publishedQ.refetch(); onDone()
    } catch (err) { toast.error(err instanceof Error ? err.message : 'Could not publish the notice') }
  }

  const input = 'w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-brand-500'
  return (
    <>
    {/* Outside the form: its buttons must not submit it. */}
    {ConfirmDialog}
    <form onSubmit={submit} className="space-y-3 rounded-xl border border-gray-200 bg-white p-5">
      <h2 className="text-sm font-semibold text-gray-800">Publish a notice</h2>
      <p className="text-xs text-gray-500">Notices are permanent: they stay on the article as part of the scholarly record.</p>
      <div className="grid grid-cols-2 gap-3">
        <div>
          <label className="block text-xs font-medium text-gray-700 mb-1">Find a published article</label>
          <input value={search} onChange={e => setSearch(e.target.value)} placeholder="Title or DOI" className={input} />
        </div>
        <div>
          <label className="block text-xs font-medium text-gray-700 mb-1">Article</label>
          <select required value={submissionId} onChange={e => setSubmissionId(e.target.value)} className={input}>
            <option value="">Choose…</option>
            {(publishedQ.data ?? []).map(a => (
              <option key={a.id} value={a.id}>{a.title.slice(0, 90)}{a.doi ? ` (${a.doi})` : ''}</option>
            ))}
          </select>
        </div>
      </div>
      <div className="grid grid-cols-3 gap-3">
        <div>
          <label className="block text-xs font-medium text-gray-700 mb-1">Type</label>
          <select value={type} onChange={e => setType(e.target.value as NoticeType)} className={input}>
            <option value="CORRECTION">Correction</option>
            <option value="EXPRESSION_OF_CONCERN">Expression of concern</option>
            <option value="RETRACTION">Retraction</option>
          </select>
        </div>
        <div className="col-span-2">
          <label className="block text-xs font-medium text-gray-700 mb-1">Title</label>
          <input required minLength={3} maxLength={300} value={title} onChange={e => setTitle(e.target.value)} className={input} />
        </div>
      </div>
      <div>
        <label className="block text-xs font-medium text-gray-700 mb-1">Notice text</label>
        <textarea required minLength={10} rows={4} value={body} onChange={e => setBody(e.target.value)} className={input} />
      </div>
      <Button type="submit" loading={createM.isPending}>Publish notice</Button>
    </form>
    </>
  )
}

export default function IntegrityPage() {
  const [flaggedOnly, setFlaggedOnly] = useState(false)
  const overviewQ = trpc.integrity.overview.useQuery({ flaggedOnly })
  // Loosely typed: the Json report columns make the inferred row type too deep for tsc.
  const rows = (overviewQ.data ?? []) as any[]

  if (isForbidden(overviewQ.error)) return <NoAccess />

  return (
    <div className="space-y-6 max-w-6xl">
      <div>
        <h1 className="text-2xl font-semibold text-gray-900">Research integrity</h1>
        <p className="mt-1 text-sm text-gray-500">Screening, similarity, reference, text and image reports across all journals, and corrections or retractions on published articles.</p>
      </div>

      <div className="rounded-xl border border-gray-200 bg-white overflow-hidden">
        <div className="flex items-center justify-between px-5 py-3 border-b border-gray-100">
          <h2 className="text-sm font-semibold text-gray-800">Reports</h2>
          <label className="flex items-center gap-2 text-xs text-gray-600">
            <input type="checkbox" checked={flaggedOnly} onChange={e => setFlaggedOnly(e.target.checked)} /> Flagged only
          </label>
        </div>
        {overviewQ.isLoading ? (
          <p className="py-10 text-center text-sm text-gray-400">Loading…</p>
        ) : rows.length === 0 ? (
          <p className="py-10 text-center text-sm text-gray-400">No reports yet.</p>
        ) : (
          <table className="w-full text-sm">
            <thead className="bg-gray-50 border-b border-gray-100">
              <tr>
                {['Article', 'Journal', 'Status', 'Screening', 'Similarity', 'References', 'Text & images', 'Notices'].map(h => (
                  <th key={h} className="px-4 py-2.5 text-left text-xs font-medium uppercase tracking-wide text-gray-500">{h}</th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-50">
              {rows.map(r => {
                const screening = r.screeningReport as any
                return (
                  <tr key={r.id} className={r.flagged ? 'bg-red-50/40' : ''}>
                    <td className="px-4 py-2.5 max-w-xs">
                      <Link href={`/dashboard/submissions/${r.id}`} className="block truncate font-medium text-gray-900 hover:text-brand-600">{r.title}</Link>
                      <p className="text-xs text-gray-400">{r.author.firstName} {r.author.lastName}{r.submittedAt ? ` · ${formatDate(r.submittedAt)}` : ''}</p>
                    </td>
                    <td className="px-4 py-2.5 text-xs text-gray-500">{r.publication.title}</td>
                    <td className="px-4 py-2.5"><StatusBadge status={r.status} /></td>
                    <td className="px-4 py-2.5 text-xs text-gray-600">
                      {reportState(screening)?.label ?? '—'}
                      {screening?.integrityFlags?.length > 0 && (
                        <p className="text-red-600">{screening.integrityFlags.join('; ')}</p>
                      )}
                    </td>
                    <td className="px-4 py-2.5 text-xs text-gray-600">
                      {similarity(r.similarityReport) != null ? `${similarity(r.similarityReport)}%` : reportState(r.similarityReport)?.label ?? '—'}
                    </td>
                    <td className="px-4 py-2.5 text-xs text-gray-600">
                      {r.referenceReport?.counts?.retracted > 0
                        ? <span className="text-red-600">{r.referenceReport.counts.retracted} retracted</span>
                        : reportState(r.referenceReport)?.label ?? '—'}
                    </td>
                    <td className="px-4 py-2.5 text-xs text-gray-600">
                      {r.integrityReport?.status === 'fail' ? <span className="text-red-600">Needs attention</span> : reportState(r.integrityReport)?.label ?? '—'}
                    </td>
                    <td className="px-4 py-2.5">
                      <div className="flex flex-wrap gap-1">
                        {r.notices.map((n: { id: string; type: string; title: string; crossref: string | null }) => (
                          <span key={n.id} title={n.title} className={`rounded-full px-2 py-0.5 text-xs font-medium ${NOTICE_STYLE[n.type]}`}>
                            {labelFor(n.type)}
                            {n.crossref === 'FAILED' && ' (Crossref failed)'}
                            {n.crossref === 'NOT_SET_UP' && ' (Crossref not set up)'}
                            {n.crossref === 'MOCK' && ' (Crossref mock: not really sent)'}
                          </span>
                        ))}
                      </div>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        )}
      </div>

      <NoticeForm onDone={() => { void overviewQ.refetch() }} />
    </div>
  )
}
