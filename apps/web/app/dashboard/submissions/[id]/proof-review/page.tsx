'use client'

import React from 'react'
import Link from 'next/link'
import { useParams } from 'next/navigation'
import { trpc } from '@/lib/trpc-client'
import { Button } from '@/components/ui/Form'
import { StatusBadge } from '@/components/ui/StatusBadge'
import { useConfirm } from '@/components/ui/ConfirmDialog'
import { ROLE_LABELS, formatDate, labelFor, engineLabel } from '@/lib/utils'
import { toast } from 'sonner'
import { useAuth } from '@/hooks/useAuth'
import {
  CheckCircle, XCircle, RefreshCw, Download, UserPlus, Eye,
} from 'lucide-react'

const EDITOR_ROLES = ['EDITOR_IN_CHIEF', 'SECTION_EDITOR', 'PRODUCTION_EDITOR', 'VENDOR_MANAGER', 'SUPER_ADMIN']
const PDF_FORMATS = ['PDF_PRINT', 'PDF_WEB']
const FORMAT_LABEL: Record<string, string> = {
  PDF_PRINT: 'PDF (Print)', PDF_WEB: 'PDF (Web)', HTML: 'HTML', EPUB: 'EPUB', JATS_XML: 'JATS XML',
}
const DECIDED = ['APPROVED', 'REJECTED', 'NEEDS_REVISION', 'SUBMITTED']

const DECISION_CONFIRM: Record<'APPROVED' | 'NEEDS_REVISION' | 'REJECTED', { title: string; message: string; label: string }> = {
  APPROVED: {
    title: 'Approve proof',
    message: 'Approve this proof? Once every proofreader approves, the paper is ready to publish.',
    label: 'Approve',
  },
  NEEDS_REVISION: {
    title: 'Request corrections',
    // OBS-22: the paper goes back only once every proofreader has finished.
    message: 'Ask for corrections to this proof? Once every proofreader has finished, the paper goes back to typesetting for them.',
    label: 'Request corrections',
  },
  REJECTED: {
    title: 'Reject proof',
    message: 'Reject this proof? It goes back to typesetting.',
    label: 'Reject',
  },
}

export default function ProofReviewPage() {
  const { id: submissionId } = useParams<{ id: string }>()
  const { user } = useAuth()
  const isEditor = EDITOR_ROLES.includes(user?.role ?? '')
  const { confirm, ConfirmDialog } = useConfirm()

  const reviewsQ  = trpc.proofReview.listForSubmission.useQuery({ submissionId })
  const outputsQ  = trpc.proofReview.listOutputs.useQuery({ submissionId })
  const editorsQ  = trpc.user.list.useQuery(
    { role: 'SECTION_EDITOR' },
    { enabled: isEditor }
  )
  const productionEditorsQ = trpc.user.list.useQuery(
    { role: 'PRODUCTION_EDITOR' },
    { enabled: isEditor }
  )
  const proofReadersQ = trpc.user.list.useQuery(
    { role: 'PROOF_READER' },
    { enabled: isEditor }
  )
  const authorsQ = trpc.proofReview.assignableAuthors.useQuery({ submissionId }, { enabled: isEditor })

  const assignM   = trpc.proofReview.assign.useMutation()
  const submitM   = trpc.proofReview.submit.useMutation()

  const reviews = (reviewsQ.data as any[]) ?? []
  const outputs = (outputsQ.data as any[]) ?? []
  // OBS-35: only the newest PDF of each kind is offered (older ones looked
  // identical, and a proof of an outdated PDF is refused anyway).
  const pdfOutputs = outputs.filter((o: any, i: number) => PDF_FORMATS.includes(o.format)
    && outputs.findIndex((x: any) => x.format === o.format && x.engine === o.engine) === i)
  const latestRound = reviews.reduce((max: number, r: any) => Math.max(max, r.round), 0)
  // Once everyone in the latest round has decided, a new reviewer starts
  // the next round (the API refuses a finished one).
  const DECIDED = ['APPROVED', 'REJECTED', 'NEEDS_REVISION', 'SUBMITTED']
  const latestDecided = latestRound > 0 && reviews.filter((r: any) => r.round === latestRound).every((r: any) => DECIDED.includes(r.status))
  const nextRound = latestRound === 0 ? 1 : latestDecided ? latestRound + 1 : latestRound

  const [selectedId, setSelectedId]         = React.useState<string | null>(null)
  const [comments, setComments]             = React.useState('')
  const [showAssign, setShowAssign]         = React.useState(false)
  const [assignEditorId, setAssignEditorId] = React.useState('')
  const [assignRound, setAssignRound]       = React.useState(1)
  const [assignOutputId, setAssignOutputId] = React.useState('')

  // Default the new assignment to the current round and the newest PDF.
  React.useEffect(() => { setAssignRound(nextRound) }, [nextRound])
  React.useEffect(() => {
    if (!assignOutputId && pdfOutputs[0]) setAssignOutputId(pdfOutputs[0].id)
  }, [pdfOutputs, assignOutputId])

  const selected = reviews.find((r: any) => r.id === selectedId)

  // Download URL is fetched lazily when user clicks
  const [downloadOutputId, setDownloadOutputId] = React.useState<string | null>(null)
  const downloadQ = trpc.proofReview.getDownloadUrl.useQuery(
    { outputId: downloadOutputId! },
    { enabled: !!downloadOutputId }
  )
  React.useEffect(() => {
    if (downloadQ.data?.url) {
      window.open(downloadQ.data.url, '_blank')
      setDownloadOutputId(null)
    }
  }, [downloadQ.data])

  const handleSubmitReview = async (status: 'APPROVED' | 'REJECTED' | 'NEEDS_REVISION') => {
    if (!selectedId) return
    const c = DECISION_CONFIRM[status]
    if (!(await confirm({ title: c.title, message: c.message, confirmLabel: c.label, danger: status === 'REJECTED' }))) return
    try {
      await submitM.mutateAsync({ id: selectedId, status, comments: comments.trim() || undefined })
      toast.success('Review submitted')
      setComments('')
      setSelectedId(null)
      reviewsQ.refetch()
    } catch (err: any) { toast.error(err.message ?? 'Failed to submit review') }
  }

  const handleAssign = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!assignEditorId || !assignOutputId) return
    try {
      await assignM.mutateAsync({ submissionId, reviewerId: assignEditorId, round: assignRound, outputId: assignOutputId })
      toast.success('Proof reviewer assigned')
      setShowAssign(false)
      setAssignEditorId('')
      reviewsQ.refetch()
    } catch (err: any) { toast.error(err.message ?? 'Failed to assign reviewer') }
  }

  // The paper's authors come first; skip them below if they're also staff.
  const authors = authorsQ.data ?? []
  const allAssignees = [
    ...authors,
    ...[
      ...(editorsQ.data ?? []),
      ...(productionEditorsQ.data ?? []),
      ...(proofReadersQ.data ?? []),
    ].filter(u => !authors.some(a => a.id === u.id)),
  ]

  const outputLabel = (o: any) =>
    [FORMAT_LABEL[o.format] ?? o.format, o.engine ? `via ${engineLabel(o.engine)}` : null,
      o.generatedAt ? `made ${formatDate(o.generatedAt)} ${new Date(o.generatedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : null]
      .filter(Boolean).join(' · ')

  return (
    <div className="space-y-6 max-w-5xl">
      {ConfirmDialog}
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-semibold text-gray-900">Proof Review</h1>
          <p className="mt-1 text-sm text-gray-500">Review typeset output and approve for publication</p>
        </div>
        {isEditor && (
          <Button onClick={() => setShowAssign(v => !v)}>
            <UserPlus size={14} />
            {showAssign ? 'Cancel' : 'Assign Reviewer'}
          </Button>
        )}
      </div>

      {/* Assign panel — editor only */}
      {isEditor && showAssign && (
        <form onSubmit={handleAssign} className="rounded-xl border border-brand-200 bg-brand-50 p-5 space-y-4">
          <h2 className="text-sm font-semibold text-brand-800">Assign Proof Reviewer</h2>
          {pdfOutputs.length === 0 ? (
            <p className="text-sm text-amber-800">
              There is no completed PDF to proof yet. Generate one on the{' '}
              <Link href="/dashboard/typesetting" className="font-medium underline">Typesetting</Link> page first.
            </p>
          ) : (
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
              <div>
                <label htmlFor="proof-assign-reviewer" className="block text-xs font-medium text-gray-600 mb-1">Reviewer</label>
                <select
                  id="proof-assign-reviewer"
                  required
                  value={assignEditorId}
                  onChange={e => setAssignEditorId(e.target.value)}
                  className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-brand-500"
                >
                  <option value="">Select a reviewer…</option>
                  {allAssignees.map((u: any) => (
                    <option key={u.id} value={u.id}>
                      {u.firstName} {u.lastName} ({ROLE_LABELS[u.role] ?? u.role})
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label htmlFor="proof-assign-output" className="block text-xs font-medium text-gray-600 mb-1">PDF to proof</label>
                <select
                  id="proof-assign-output"
                  required
                  value={assignOutputId}
                  onChange={e => setAssignOutputId(e.target.value)}
                  className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-brand-500"
                >
                  {pdfOutputs.map((o: any) => (
                    <option key={o.id} value={o.id}>{outputLabel(o)}</option>
                  ))}
                </select>
              </div>
              <div>
                <label htmlFor="proof-assign-round" className="block text-xs font-medium text-gray-600 mb-1">Round</label>
                <input
                  id="proof-assign-round"
                  type="number"
                  min="1"
                  value={assignRound}
                  onChange={e => setAssignRound(Number(e.target.value))}
                  className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-brand-500"
                />
              </div>
            </div>
          )}
          <Button type="submit" loading={assignM.isPending} disabled={pdfOutputs.length === 0}>Assign</Button>
        </form>
      )}

      {/* Typeset outputs — download panel */}
      {isEditor && outputs.length > 0 && (
        <div className="rounded-xl border border-gray-200 bg-white p-5">
          <h2 className="text-sm font-semibold text-gray-800 mb-3">Typeset Outputs</h2>
          <div className="space-y-2">
            {outputs.map((out: any) => (
              <div key={out.id} className="flex items-center justify-between rounded-lg border border-gray-100 bg-gray-50 px-4 py-2.5">
                <div className="text-sm">
                  <span className="font-medium">{outputLabel(out)}</span>
                </div>
                <button
                  onClick={() => setDownloadOutputId(out.id)}
                  disabled={downloadQ.isLoading && downloadOutputId === out.id}
                  className="inline-flex items-center gap-1 rounded-lg bg-gray-100 px-3 py-1 text-xs font-medium text-gray-600 hover:bg-gray-200 transition-colors"
                >
                  <Download size={12} />
                  {downloadQ.isLoading && downloadOutputId === out.id ? 'Preparing…' : 'Download'}
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
        {/* Reviews list */}
        <div className="md:col-span-1 space-y-3">
          <h2 className="text-sm font-semibold text-gray-700 uppercase tracking-wide">Reviews</h2>

          {reviewsQ.isLoading ? (
            <div className="flex justify-center py-8">
              <div className="h-5 w-5 animate-spin rounded-full border-2 border-brand-500 border-t-transparent" />
            </div>
          ) : reviews.length === 0 ? (
            <div className="rounded-xl border border-dashed border-gray-300 py-10 text-center">
              <Eye size={28} className="text-gray-300 mx-auto mb-2" aria-hidden="true" />
              <p className="text-xs text-gray-400">No proof reviews assigned</p>
            </div>
          ) : (
            // A card with a real link, not a link inside a <button>: some
            // browsers deliver clicks on a button's children to the button
            // itself, so "Open proof workbench" used to just expand the panel.
            reviews.map((r: any) => (
              <div
                key={r.id}
                className={[
                  'rounded-xl border-2 p-4 transition-colors',
                  selectedId === r.id ? 'border-brand-400 bg-brand-50' : 'border-gray-200 bg-white',
                ].join(' ')}
              >
                <div className="flex items-start justify-between gap-2 mb-1.5">
                  <p className="text-sm font-medium text-gray-900 truncate">
                    {r.reviewer?.firstName} {r.reviewer?.lastName}
                  </p>
                  <StatusBadge status={r.status} className="shrink-0" />
                </div>
                <p className="text-xs text-gray-400">Round {r.round}</p>
                {r.submittedAt && (
                  <p className="text-xs text-gray-400 mt-0.5">Submitted {formatDate(r.submittedAt)}</p>
                )}
                <div className="mt-2 flex items-center gap-3">
                  <button
                    type="button"
                    onClick={() => { setSelectedId(r.id); setComments('') }}
                    className="text-xs font-medium text-gray-600 hover:text-gray-900 hover:underline"
                  >
                    View details
                  </button>
                  {/* The author opens only the round they were asked to check. */}
                  {(isEditor || r.reviewerId === user?.id) && (
                    <Link
                      href={`/dashboard/submissions/${submissionId}/proof/${r.id}`}
                      className="text-xs font-medium text-brand-600 hover:underline"
                    >
                      Open proof workbench →
                    </Link>
                  )}
                </div>
              </div>
            ))
          )}
        </div>

        {/* Detail panel */}
        <div className="md:col-span-2">
          {!selected ? (
            <div className="flex items-center justify-center rounded-xl border border-dashed border-gray-200 bg-gray-50 py-24">
              <p className="text-sm text-gray-400">Select a review to see details</p>
            </div>
          ) : (
            <div className="space-y-4">
              {/* Reviewer info */}
              <div className="rounded-xl border border-gray-200 bg-white p-5">
                <div className="flex items-center justify-between mb-3">
                  <div>
                    <p className="font-semibold text-gray-900">{selected.reviewer?.firstName} {selected.reviewer?.lastName}</p>
                    <p className="text-xs text-gray-400">{selected.reviewer?.email}</p>
                  </div>
                  <StatusBadge status={selected.status} />
                </div>
                <div className="grid grid-cols-2 gap-3 pt-3 border-t border-gray-100 text-sm">
                  <div>
                    <p className="text-xs text-gray-400">Round</p>
                    <p className="font-medium">{selected.round}</p>
                  </div>
                  {selected.submittedAt && (
                    <div>
                      <p className="text-xs text-gray-400">Submitted</p>
                      <p className="font-medium">{formatDate(selected.submittedAt)}</p>
                    </div>
                  )}
                </div>
              </div>

              {/* Output download */}
              {selected.output && (
                <div className="rounded-xl border border-gray-200 bg-white p-5">
                  <h3 className="text-sm font-semibold text-gray-800 mb-3">Output for Review</h3>
                  <div className="flex items-center justify-between rounded-lg bg-gray-50 border border-gray-100 px-4 py-3">
                    <div className="text-sm">
                      <p className="font-medium">{outputLabel(selected.output)}</p>
                      <p className="text-xs text-gray-400 mt-0.5">{labelFor(selected.output.status)}</p>
                    </div>
                    {selected.output.status === 'COMPLETED' && (
                      <button
                        onClick={() => setDownloadOutputId(selected.output.id)}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-white border border-gray-200 px-3 py-1.5 text-xs font-medium text-gray-700 hover:bg-gray-100 transition-colors"
                      >
                        <Download size={12} /> Download
                      </button>
                    )}
                  </div>
                </div>
              )}

              {/* Submitted comments */}
              {DECIDED.includes(selected.status) && selected.comments && (
                <div className="rounded-xl border border-gray-200 bg-white p-5">
                  <h3 className="text-sm font-semibold text-gray-800 mb-2">Reviewer Comments</h3>
                  <p className="text-sm text-gray-700 whitespace-pre-wrap">{selected.comments}</p>
                </div>
              )}

              {/* Submit form — for assigned reviewer only, when OPEN or IN_PROGRESS.
                  proofReview.submit checks review.reviewerId === ctx.user.id with
                  no editor bypass, so an editor who isn't the assignee would 403. */}
              {(selected.status === 'OPEN' || selected.status === 'IN_PROGRESS') &&
                user?.id === selected.reviewerId && (
                <div className="rounded-xl border border-gray-200 bg-white p-5 space-y-4">
                  <h3 className="text-sm font-semibold text-gray-800">Submit Your Review</h3>

                  <div>
                    <label htmlFor="proof-review-comments" className="block text-xs font-medium text-gray-600 mb-1.5">
                      Comments (optional)
                    </label>
                    <textarea
                      id="proof-review-comments"
                      value={comments}
                      onChange={e => setComments(e.target.value)}
                      rows={4}
                      placeholder="Describe any issues found in the typeset proof…"
                      className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-brand-500 resize-none"
                    />
                  </div>

                  <div className="flex gap-2">
                    <Button
                      className="flex-1 justify-center"
                      onClick={() => handleSubmitReview('APPROVED')}
                      loading={submitM.isPending}
                    >
                      <CheckCircle size={14} /> Approve
                    </Button>
                    <Button
                      variant="secondary"
                      className="flex-1 justify-center"
                      onClick={() => handleSubmitReview('NEEDS_REVISION')}
                      loading={submitM.isPending}
                    >
                      <RefreshCw size={14} /> Needs Revision
                    </Button>
                    <Button
                      variant="secondary"
                      className="flex-1 justify-center text-red-600"
                      onClick={() => handleSubmitReview('REJECTED')}
                      loading={submitM.isPending}
                    >
                      <XCircle size={14} /> Reject
                    </Button>
                  </div>
                </div>
              )}

              {/* Decided state */}
              {DECIDED.includes(selected.status) && (
                <div className={[
                  'flex items-center gap-2 rounded-xl border p-4 text-sm font-medium',
                  selected.status === 'APPROVED'
                    ? 'border-green-200 bg-green-50 text-green-700'
                    : selected.status === 'REJECTED'
                    ? 'border-red-200 bg-red-50 text-red-700'
                    : 'border-amber-200 bg-amber-50 text-amber-700',
                ].join(' ')}>
                  {selected.status === 'APPROVED'
                    ? <><CheckCircle size={16} /> Approved</>
                    : selected.status === 'REJECTED'
                    ? <><XCircle size={16} /> Rejected</>
                    : selected.status === 'NEEDS_REVISION'
                    ? <><RefreshCw size={16} /> Needs revision</>
                    : <>Decision recorded</>
                  }
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
