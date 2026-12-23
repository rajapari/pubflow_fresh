'use client'

import { useState } from 'react'
import Link from 'next/link'
import { toast } from 'sonner'
import { ChevronRight, Users, ArrowRight, XCircle, CheckCircle, Clock } from 'lucide-react'
import { trpc } from '@/components/providers'
import { StatusBadge } from '@/components/ui/StatusBadge'
import { Modal } from '@/components/ui/Modal'
import { useConfirm } from '@/components/ui/ConfirmDialog'
import { formatDate, labelFor } from '@/lib/utils'
import { useAuth } from '@/hooks/useAuth'
import { useActionLock } from '@/hooks/useActionLock'
import { NoAccess } from '@/components/ui/NoAccess'
import { EDITORIAL_PAGE_ROLES } from '@/components/layout/Sidebar'
import { hasMinRole, isEditorialStaff, workflowFor, decisionsAt, stageOf, nextAdvance, takesDecision, MAX_REVISION_ROUNDS, DESK_REJECT_STAGES, type UserRole } from '@pubflow/types'

const TABS = [
  // Books (X4): contracted books in their editing rounds, or waiting for
  // their manuscript or parts, sit with the incoming work.
  { key: 'incoming',   label: 'Incoming',    statuses: ['SUBMITTED', 'DESK_REVIEW', 'CONTRACT', 'MANUSCRIPT_DELIVERY', 'DEVELOPMENTAL_EDIT', 'STRUCTURAL_EDIT', 'LINE_EDIT', 'SENSITIVITY_READ', 'FACT_CHECK', 'LEGAL_READ', 'CHAPTERS_IN_PROGRESS', 'ENTRIES_IN_PROGRESS', 'VOLUMES_IN_PROGRESS'] },
  { key: 'review',     label: 'Peer Review', statuses: ['PEER_REVIEW', 'REVISED', 'PROPOSAL_REVIEW'] },
  // APPROVED belongs here too — it's the final production stage (ready to
  // publish), not a dead end. It used to fall into neither this tab nor
  // "Incoming"/"Peer Review", only "All", with no action shown either way.
  { key: 'production', label: 'Production',  statuses: ['ACCEPTED', 'COPY_EDITING', 'ARTWORK_PROCESSING', 'TYPESETTING', 'PROOF_REVIEW', 'APPROVED', 'READY_FOR_ASSEMBLY', 'ASSEMBLY', 'INDEXING', 'FINAL_PROOFS'] },
  { key: 'all',        label: 'All',         statuses: [] },
] as const

type TabKey = typeof TABS[number]['key']

interface AssignModal {
  submissionId: string
  submissionTitle: string
}

interface CopyEditModal {
  submissionId: string
  submissionTitle: string
}

const DECISION_LABELS: Record<string, string> = {
  ACCEPT: 'Accept', MINOR_REVISION: 'Minor revision', MAJOR_REVISION: 'Major revision', REJECT: 'Reject', DESK_REJECT: 'Desk reject',
}

interface DecisionModal {
  submissionId: string
  submissionTitle: string
  currentStatus: string
  workflowKey?: string | null
  revisionRound: number
}

// OBS-47: the page opened by its address for roles without it in their menu.
// The server still refuses their actions; this just doesn't offer them.
export default function EditorialPage() {
  const { user, ready } = useAuth()
  if (!ready || !user) return null
  if (!EDITORIAL_PAGE_ROLES.includes(user.role)) return <NoAccess />
  return <EditorialDesk />
}

function EditorialDesk() {
  const { user } = useAuth()
  // submission.makeDecision is a chiefEditorProcedure (rank >= EDITOR_IN_CHIEF)
  // — SECTION_EDITOR has nav access to this page but would get a FORBIDDEN
  // from the backend, so hide the button rather than show-then-fail.
  const canDecide = !!user && hasMinRole(user.role as UserRole, 'EDITOR_IN_CHIEF')
  // Reviewer assignment and chasing: editorial staff (incl. the managing
  // editor and, for their special issue only, guest editors).
  const canAssign = !!user && isEditorialStaff(user.role)
  // Production editors and vendor project managers run production only: no
  // peer review or decisions, so they get the Production tab alone.
  // A book's project editor runs its production only; acquisitions and
  // volume editors its review only (X5).
  const productionOnly = user?.role === 'PRODUCTION_EDITOR' || user?.role === 'VENDOR_MANAGER' || user?.role === 'PROJECT_EDITOR'
  // Managing and guest editors run peer review only (the backend refuses
  // production moves for them).
  const editorialOnly = user?.role === 'MANAGING_EDITOR' || user?.role === 'GUEST_EDITOR'
    || user?.role === 'ACQUISITIONS_EDITOR' || user?.role === 'VOLUME_EDITOR'
  const canAssignCopyEditor = productionOnly || (!!user && hasMinRole(user.role as UserRole, 'SECTION_EDITOR') && !editorialOnly)
  const visibleTabs = productionOnly ? TABS.filter(t => t.key === 'production')
    : editorialOnly ? TABS.filter(t => t.key !== 'production') : TABS
  const [activeTab, setActiveTab]       = useState<TabKey>(productionOnly ? 'production' : 'incoming')
  const [page, setPage]                 = useState(1)
  const [assignModal, setAssignModal]   = useState<AssignModal | null>(null)
  const [decisionModal, setDecisionModal] = useState<DecisionModal | null>(null)
  // Returning a paper to its author before review, with what to change.
  const [returnModal, setReturnModal] = useState<{ submissionId: string; submissionTitle: string } | null>(null)
  const [returnReason, setReturnReason] = useState('')
  const [copyEditModal, setCopyEditModal] = useState<CopyEditModal | null>(null)
  const { locked, guard } = useActionLock()
  const { confirm, ConfirmDialog } = useConfirm()

  const tab = visibleTabs.find(t => t.key === activeTab) ?? visibleTabs[0]!
  // TABS use `as const` so statuses are narrow tuples; cast for runtime comparisons
  const statuses = tab.statuses as unknown as string[]

  // Filtering by the whole status set server-side, before pagination, is
  // the actual fix — this used to fetch one plain page (whatever the 20
  // most recent submissions across every status happened to be) and only
  // THEN filter it down client-side to the tab's statuses. A tab whose
  // matches weren't among that one page's 20 showed too few results, or
  // "No submissions", while more sat on a page that was never fetched.
  const submissionsQ = trpc.submission.list.useQuery({
    statuses: statuses.length > 0 ? (statuses as any) : undefined,
    page,
    limit: 20,
  })

  const submissions = submissionsQ.data?.submissions ?? []

  const reviewersQ = trpc.user.list.useQuery({ role: 'PEER_REVIEWER' }, { enabled: !!assignModal })
  // Ranked suggestions + conflict-of-interest exclusions for the open
  // submission. Advisory: the full list stays available below.
  const suggestQ = trpc.editorial.suggestReviewers.useQuery(
    { submissionId: assignModal?.submissionId ?? '', limit: 5 },
    { enabled: !!assignModal, staleTime: 60_000 },
  )
  const conflictById = new Map(
    (suggestQ.data?.excluded ?? []).map(e => [e.id, e] as const),
  )
  const copyEditorsQ = trpc.user.list.useQuery({ role: 'COPY_EDITOR' }, { enabled: !!copyEditModal })

  const advanceMutation       = trpc.submission.advanceStatus.useMutation()
  const decisionMutation      = trpc.submission.makeDecision.useMutation()
  const assignMutation        = trpc.review.assignReviewer.useMutation()
  const copyEditAssignMutation = trpc.copyEdit.assign.useMutation()

  const [dueDate, setDueDate]       = useState('')
  const [reviewerId, setReviewerId] = useState('')
  // No default: a decision is always chosen on purpose (it used to start on Accept).
  const [decision, setDecision]     = useState<'' | 'ACCEPT' | 'MINOR_REVISION' | 'MAJOR_REVISION' | 'REJECT' | 'DESK_REJECT'>('')
  const draftLetterM = trpc.editorial.draftDecisionLetter.useMutation()
  const [decisionNotes, setDecisionNotes] = useState('')
  const [copyEditorId, setCopyEditorId] = useState('')
  const [copyEditNotes, setCopyEditNotes] = useState('')
  const [copyEditDue, setCopyEditDue] = useState('')

  async function handleReturn() {
    if (!returnModal || !returnReason.trim()) return
    try {
      await advanceMutation.mutateAsync({ submissionId: returnModal.submissionId, toStatus: 'DRAFT', note: returnReason.trim() })
      toast.success('Returned to the author, who has been emailed')
      setReturnModal(null); setReturnReason('')
      submissionsQ.refetch()
    } catch (err: any) {
      toast.error(err?.message ?? 'Could not return it')
    }
  }

  async function handleAdvance(submissionId: string, toStatus: string) {
    try {
      await advanceMutation.mutateAsync({ submissionId, toStatus: toStatus as any })
      toast.success(`Moved to ${labelFor(toStatus)}`)
      submissionsQ.refetch()
    } catch (err: any) {
      // Outstanding artwork is a warning, not a block: show it and let the
      // editor choose to continue anyway.
      if (err?.data?.code === 'PRECONDITION_FAILED') {
        const go = await confirm({
          title: `Move to ${labelFor(toStatus)}?`,
          message: `${err.message}\n\nReview the files on the Artwork Review page first, or continue anyway.`,
          confirmLabel: 'Continue anyway',
        })
        if (!go) return
        try {
          await advanceMutation.mutateAsync({ submissionId, toStatus: toStatus as any, acknowledgeArtworkIssues: true })
          toast.success(`Moved to ${labelFor(toStatus)}`)
          submissionsQ.refetch()
        } catch (retryErr: any) {
          toast.error(retryErr.message ?? 'Failed to advance status')
        }
        return
      }
      toast.error(err.message ?? 'Failed to advance status')
    }
  }

  async function handleAssign() {
    if (!assignModal || !reviewerId) return
    const send = (acknowledgeConflict?: boolean) => assignMutation.mutateAsync({
      submissionId: assignModal.submissionId,
      reviewerId,
      dueAt: dueDate ? new Date(dueDate) : undefined,
      acknowledgeConflict,
    })
    const done = () => {
      toast.success('Reviewer assigned successfully')
      setAssignModal(null)
      setReviewerId('')
      setDueDate('')
      submissionsQ.refetch()
      suggestQ.refetch()
    }
    try {
      await send()
      done()
    } catch (err: any) {
      // Shared institution is a warning, not a block: let the editor decide.
      if (err?.data?.code === 'PRECONDITION_FAILED') {
        const go = await confirm({
          title: 'Possible conflict of interest',
          message: `${err.message}

Assign this reviewer anyway?`,
          confirmLabel: 'Assign anyway',
        })
        if (!go) return
        try { await send(true); done() } catch (e: any) { toast.error(e.message ?? 'Failed to assign reviewer') }
        return
      }
      toast.error(err.message ?? 'Failed to assign reviewer')
    }
  }

  async function handleAssignCopyEditor() {
    if (!copyEditModal || !copyEditorId) return
    try {
      await copyEditAssignMutation.mutateAsync({
        submissionId: copyEditModal.submissionId,
        editorId: copyEditorId,
        notes: copyEditNotes || undefined,
        dueDate: copyEditDue ? new Date(copyEditDue) : undefined,
      })
      toast.success('Copy editor assigned successfully')
      setCopyEditModal(null)
      setCopyEditorId('')
      setCopyEditNotes('')
      setCopyEditDue('')
      submissionsQ.refetch()
    } catch (err: any) {
      toast.error(err.message ?? 'Failed to assign copy editor')
    }
  }

  async function draftLetter() {
    if (!decisionModal || !decision) return
    if (decisionNotes.trim() && !(await confirm({
      title: 'Replace your letter?', message: 'The draft from the reviews will replace what you have written.', confirmLabel: 'Replace',
    }))) return
    try {
      const { letter } = await draftLetterM.mutateAsync({ submissionId: decisionModal.submissionId, decision })
      setDecisionNotes(letter)
    } catch (err: any) {
      toast.error(err.message ?? 'Could not draft the letter')
    }
  }

  async function handleDecision() {
    if (!decisionModal) return
    if (!decision) { toast.error('Choose a decision'); return }
    try {
      await decisionMutation.mutateAsync({
        submissionId: decisionModal.submissionId,
        decision,
        notes: decisionNotes || undefined,
      })
      toast.success(`Decision recorded: ${labelFor(decision)}`)
      setDecisionModal(null)
      setDecision('')
      setDecisionNotes('')
      submissionsQ.refetch()
    } catch (err: any) {
      toast.error(err.message ?? 'Failed to record decision')
    }
  }

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-2xl font-semibold text-gray-900">Editorial Dashboard</h1>
        <p className="mt-1 text-sm text-gray-500">Manage the full submission workflow</p>
      </div>

      {/* Tabs */}
      <div className="flex gap-1 border-b border-gray-200">
        {visibleTabs.map((t) => (
          <button
            key={t.key}
            onClick={() => { setActiveTab(t.key); setPage(1) }}
            className={`px-4 py-2 text-sm font-medium border-b-2 transition-colors ${
              tab.key === t.key
                ? 'border-brand-500 text-brand-600'
                : 'border-transparent text-gray-500 hover:text-gray-700'
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {/* Submission table */}
      <div className="rounded-xl border border-gray-200 bg-white overflow-hidden">
        {submissionsQ.isLoading ? (
          <div className="flex items-center justify-center py-16">
            <div className="h-6 w-6 animate-spin rounded-full border-2 border-brand-500 border-t-transparent" />
          </div>
        ) : submissions.length === 0 ? (
          <div className="flex flex-col items-center py-16 text-sm text-gray-500">
            No submissions in this stage
          </div>
        ) : (
          <>
            <table className="w-full text-sm">
              <thead className="border-b border-gray-200 bg-gray-50">
                <tr>
                  {['Title', 'Author', 'Journal', 'Status', 'Date', 'Actions'].map(h => (
                    <th key={h} className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wide">{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {submissions.map((sub: any) => {
                  // Each article's own workflow (X4) says what comes next.
                  const flow = workflowFor(sub.workflowKey)
                  const nextMove = nextAdvance(flow, sub.status)
                  const editorialMove = stageOf(flow, sub.status)?.phase === 'editorial'
                  const allowed = nextMove && (!nextMove.minRole || canDecide)
                  const nextStatus = (editorialOnly && !editorialMove) || (productionOnly && editorialMove) || !allowed ? undefined : nextMove.to
                  const startsCopyEdit = flow.transitions.some(t => t.from === sub.status && t.action === 'assign-copyeditor')
                  const viaIssue = flow.transitions.some(t => t.from === sub.status && t.action === 'publish-issue')
                  const canReturn = canAssign && !productionOnly && flow.transitions.some(t => t.from === sub.status && t.to === 'DRAFT' && t.action === 'advance')
                  return (
                    <tr key={sub.id} className="hover:bg-gray-50 transition-colors">
                      <td className="px-4 py-3 max-w-xs">
                        <Link href={`/dashboard/submissions/${sub.id}`} className="font-medium text-gray-900 hover:text-brand-600 truncate block">
                          {sub.title}
                        </Link>
                        {!user?.vendorId && <p className="text-xs text-gray-400">{sub._count?.reviews ?? 0} review{(sub._count?.reviews ?? 0) === 1 ? '' : 's'}</p>}
                      </td>
                      <td className="px-4 py-3 text-gray-600 text-xs">
                        {sub.author?.firstName} {sub.author?.lastName}
                      </td>
                      <td className="px-4 py-3 text-gray-500 text-xs">{sub.publication?.title}</td>
                      <td className="px-4 py-3"><StatusBadge status={sub.status} /></td>
                      <td className="px-4 py-3 text-xs text-gray-400">{formatDate(sub.createdAt)}</td>
                      <td className="px-4 py-3">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          {/* Advance to next stage — excludes PEER_REVIEW (must
                              complete via Assign Reviewer / reviews), ACCEPTED
                              and COPY_EDITING (must go through Assign Copy
                              Editor / copyEdit.approve — the backend rejects a
                              blind jump either way, so a generic advance here
                              would just 400). */}
                          {/* PROOF_REVIEW is excluded too: approval comes from
                              the proofreader's decision, never a bare button
                              (the backend refuses it without one). */}
                          {nextStatus && !['PEER_REVIEW', 'ACCEPTED', 'COPY_EDITING', 'PROOF_REVIEW', 'PUBLISHED'].includes(sub.status) && (
                            <button
                              onClick={guard(() => handleAdvance(sub.id, nextStatus))}
                              disabled={advanceMutation.isPending || locked}
                              className="flex items-center gap-1 rounded-md bg-brand-50 px-2 py-1 text-xs font-medium text-brand-700 hover:bg-brand-100 transition-colors"
                            >
                              <ArrowRight size={12} />
                              {labelFor(nextStatus)}
                            </button>
                          )}

                          {/* Before review: back to the author for changes, with the reason. */}
                          {canReturn && (
                            <button
                              onClick={() => { setReturnReason(''); setReturnModal({ submissionId: sub.id, submissionTitle: sub.title }) }}
                              className="rounded-md bg-gray-100 px-2 py-1 text-xs font-medium text-gray-700 hover:bg-gray-200 transition-colors"
                            >
                              Return to author
                            </button>
                          )}

                          {/* Assign copy editor — the only way ACCEPTED should
                              move to COPY_EDITING; creates the actual CopyEdit
                              task instead of silently skipping it. */}
                          {canAssignCopyEditor && startsCopyEdit && (
                            <button
                              onClick={() => setCopyEditModal({ submissionId: sub.id, submissionTitle: sub.title })}
                              className="flex items-center gap-1 rounded-md bg-teal-50 px-2 py-1 text-xs font-medium text-teal-700 hover:bg-teal-100 transition-colors"
                            >
                              <Users size={12} />
                              Assign Copy Editor
                            </button>
                          )}

                          {/* APPROVED is ready to publish — the actual
                              publish flow lives on the journal's own page
                              (New Issue → Assign → Publish), which nothing
                              here used to point to at all. */}
                          {!user?.vendorId && viaIssue && sub.publication?.id && (
                            <Link href={`/dashboard/publications/${sub.publication.id}`}
                              className="flex items-center gap-1 rounded-md bg-green-50 px-2 py-1 text-xs font-medium text-green-700 hover:bg-green-100 transition-colors">
                              <ArrowRight size={12} />
                              Publish (via Issues)
                            </Link>
                          )}

                          {/* Proof review is run from its own page: assign a
                              proofreader (which starts the stage) and follow
                              the decision. Nothing used to link there. */}
                          {['TYPESETTING', 'PROOF_REVIEW'].includes(sub.status) && (
                            <Link href={`/dashboard/submissions/${sub.id}/proof-review`}
                              className="flex items-center gap-1 rounded-md bg-violet-50 px-2 py-1 text-xs font-medium text-violet-700 hover:bg-violet-100 transition-colors">
                              <ArrowRight size={12} />
                              Proof review
                            </Link>
                          )}

                          {/* COPY_EDITING has no generic advance — it completes
                              via copyEdit.approve on the Copy Editing queue. */}
                          {sub.status === 'COPY_EDITING' && (
                            <Link href="/dashboard/copyediting"
                              className="flex items-center gap-1 rounded-md bg-teal-50 px-2 py-1 text-xs font-medium text-teal-700 hover:bg-teal-100 transition-colors">
                              <ArrowRight size={12} />
                              Copy Editing queue
                            </Link>
                          )}

                          {/* Assign reviewer (for DESK_REVIEW or PEER_REVIEW) */}
                          {canAssign && ['DESK_REVIEW', 'PEER_REVIEW', 'REVISED'].includes(sub.status) && (
                            <button
                              onClick={() => setAssignModal({ submissionId: sub.id, submissionTitle: sub.title })}
                              className="flex items-center gap-1 rounded-md bg-purple-50 px-2 py-1 text-xs font-medium text-purple-700 hover:bg-purple-100 transition-colors"
                            >
                              <Users size={12} />
                              Assign Reviewer
                            </button>
                          )}

                          {/* Editorial decision (for DESK_REVIEW or PEER_REVIEW stage) */}
                          {canDecide && takesDecision(flow, sub.status) && (
                            <button
                              onClick={() => setDecisionModal({ submissionId: sub.id, submissionTitle: sub.title, currentStatus: sub.status, workflowKey: (sub as { workflowKey?: string | null }).workflowKey, revisionRound: (sub as { revisionRound?: number }).revisionRound ?? 0 })}
                              className="flex items-center gap-1 rounded-md bg-amber-50 px-2 py-1 text-xs font-medium text-amber-700 hover:bg-amber-100 transition-colors"
                            >
                              <CheckCircle size={12} />
                              Decision
                            </button>
                          )}

                          <Link href={`/dashboard/submissions/${sub.id}`}
                            className="flex items-center gap-1 rounded-md bg-gray-100 px-2 py-1 text-xs font-medium text-gray-600 hover:bg-gray-200 transition-colors">
                            <ChevronRight size={12} />
                            Open
                          </Link>
                        </div>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>

            {(submissionsQ.data?.total ?? 0) > 20 && (
              <div className="flex items-center justify-between border-t border-gray-200 px-4 py-3">
                <p className="text-xs text-gray-500">Page {page} of {Math.ceil((submissionsQ.data?.total ?? 0) / 20)}</p>
                <div className="flex gap-2">
                  <button onClick={() => setPage(p => Math.max(1, p - 1))} disabled={page === 1}
                    className="rounded border border-gray-200 px-3 py-1 text-xs disabled:opacity-40 hover:bg-gray-50">Previous</button>
                  <button onClick={() => setPage(p => p + 1)}
                    disabled={page >= Math.ceil((submissionsQ.data?.total ?? 0) / 20)}
                    className="rounded border border-gray-200 px-3 py-1 text-xs disabled:opacity-40 hover:bg-gray-50">Next</button>
                </div>
              </div>
            )}
          </>
        )}
      </div>

      {/* Assign Reviewer Modal */}
      {assignModal && (
        <Modal onClose={() => setAssignModal(null)}>
          <div className="flex items-center justify-between mb-4">
            <h2 className="text-lg font-semibold text-gray-900">Assign Reviewer</h2>
            <button onClick={() => setAssignModal(null)} className="text-gray-400 hover:text-gray-600"><XCircle size={20} /></button>
          </div>
          <p className="text-sm text-gray-600 mb-4 truncate">{assignModal.submissionTitle}</p>

          <div className="space-y-4">
            {/* Suggested reviewers (topical fit, workload, conflicts removed) */}
            <div>
              <p className="block text-sm font-medium text-gray-700 mb-1">Suggested</p>
              {suggestQ.isLoading ? (
                <p className="text-sm text-gray-400">Finding suitable reviewers…</p>
              ) : suggestQ.isError ? (
                <p className="text-sm text-gray-400">Suggestions unavailable. Choose from the full list below.</p>
              ) : !suggestQ.data?.candidates.length ? (
                <p className="text-sm text-gray-400">No conflict-free reviewers to suggest. Choose from the full list below.</p>
              ) : (
                <ul className="space-y-1.5">
                  {suggestQ.data.candidates.map(c => (
                    <li key={c.id}>
                      <button
                        type="button"
                        onClick={() => setReviewerId(c.id)}
                        className={[
                          'w-full rounded-lg border px-3 py-2 text-left text-sm transition-colors',
                          reviewerId === c.id ? 'border-brand-500 bg-brand-50' : 'border-gray-200 hover:bg-gray-50',
                        ].join(' ')}
                      >
                        <span className="font-medium text-gray-900">{c.name}</span>
                        <span className="text-gray-500"> · {c.affiliation ?? 'affiliation not recorded'}</span>
                        <span className="block text-xs text-gray-500">
                          {c.keywordHits > 0 ? `${c.keywordHits} keyword match${c.keywordHits === 1 ? '' : 'es'} · ` : ''}
                          {c.activeLoad} open review{c.activeLoad === 1 ? '' : 's'} · {c.reviewsDone} completed
                        </span>
                        {suggestQ.data?.aiRationale?.[c.id] && (
                          <span className="block text-xs text-brand-700">{suggestQ.data.aiRationale[c.id]}</span>
                        )}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              {suggestQ.data && suggestQ.data.candidates.some(c => !c.affiliation) && (
                <p className="mt-1.5 text-xs text-amber-700">
                  Reviewers without a recorded affiliation can&apos;t be checked for a shared institution. Add it under
                  Settings › Team Members.
                </p>
              )}
            </div>
            <div>
              <label htmlFor="assign-reviewer-select" className="block text-sm font-medium text-gray-700 mb-1">All reviewers</label>
              {reviewersQ.isLoading ? (
                <p className="text-sm text-gray-400">Loading reviewers...</p>
              ) : (
                <select
                  id="assign-reviewer-select"
                  value={reviewerId}
                  onChange={e => setReviewerId(e.target.value)}
                  className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-brand-500"
                >
                  <option value="">Select a reviewer…</option>
                  {(reviewersQ.data ?? []).map((r: any) => {
                    const conflict = conflictById.get(r.id)
                    return (
                      <option key={r.id} value={r.id} disabled={conflict?.hard}>
                        {r.firstName} {r.lastName} ({r.email}){conflict ? ` — ${conflict.hard ? '' : '⚠ '}${conflict.reason}` : ''}
                      </option>
                    )
                  })}
                </select>
              )}
            </div>
            <div>
              <label htmlFor="assign-reviewer-due-date" className="block text-sm font-medium text-gray-700 mb-1">Due date (optional)</label>
              <input
                id="assign-reviewer-due-date"
                type="date"
                min={new Date(Date.now() - new Date().getTimezoneOffset() * 60_000).toISOString().slice(0, 10)}
                value={dueDate}
                onChange={e => setDueDate(e.target.value)}
                className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-brand-500"
              />
            </div>
          </div>

          <div className="mt-6 flex gap-3">
            <button
              onClick={handleAssign}
              disabled={!reviewerId || assignMutation.isPending}
              className="flex-1 rounded-lg bg-brand-500 px-4 py-2 text-sm font-medium text-white hover:bg-brand-600 disabled:opacity-50 transition-colors"
            >
              {assignMutation.isPending ? 'Assigning…' : 'Assign'}
            </button>
            <button
              onClick={() => setAssignModal(null)}
              className="flex-1 rounded-lg border border-gray-300 px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50"
            >
              Cancel
            </button>
          </div>
        </Modal>
      )}

      {/* Assign Copy Editor Modal */}
      {copyEditModal && (
        <Modal onClose={() => setCopyEditModal(null)}>
          <div className="flex items-center justify-between mb-4">
            <h2 className="text-lg font-semibold text-gray-900">Assign Copy Editor</h2>
            <button onClick={() => setCopyEditModal(null)} className="text-gray-400 hover:text-gray-600"><XCircle size={20} /></button>
          </div>
          <p className="text-sm text-gray-600 mb-4 truncate">{copyEditModal.submissionTitle}</p>

          <div className="space-y-4">
            <div>
              <label htmlFor="assign-copyeditor-select" className="block text-sm font-medium text-gray-700 mb-1">Copy editor</label>
              {copyEditorsQ.isLoading ? (
                <p className="text-sm text-gray-400">Loading copy editors...</p>
              ) : (
                <select
                  id="assign-copyeditor-select"
                  value={copyEditorId}
                  onChange={e => setCopyEditorId(e.target.value)}
                  className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-brand-500"
                >
                  <option value="">Select a copy editor…</option>
                  {(copyEditorsQ.data ?? []).map((c: any) => (
                    <option key={c.id} value={c.id}>
                      {c.firstName} {c.lastName} ({c.email})
                    </option>
                  ))}
                </select>
              )}
            </div>
            <div>
              <label htmlFor="assign-copyeditor-due" className="block text-sm font-medium text-gray-700 mb-1">Due date (optional)</label>
              <input
                id="assign-copyeditor-due"
                type="date"
                min={new Date(Date.now() - new Date().getTimezoneOffset() * 60_000).toISOString().slice(0, 10)}
                value={copyEditDue}
                onChange={e => setCopyEditDue(e.target.value)}
                className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-brand-500"
              />
            </div>
            <div>
              <label htmlFor="assign-copyeditor-notes" className="block text-sm font-medium text-gray-700 mb-1">Notes (optional)</label>
              <textarea
                id="assign-copyeditor-notes"
                value={copyEditNotes}
                onChange={e => setCopyEditNotes(e.target.value)}
                rows={3}
                placeholder="Style notes, deadlines, anything the copy editor should know…"
                className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-brand-500 resize-none"
              />
            </div>
          </div>

          <div className="mt-6 flex gap-3">
            <button
              onClick={handleAssignCopyEditor}
              disabled={!copyEditorId || copyEditAssignMutation.isPending}
              className="flex-1 rounded-lg bg-brand-500 px-4 py-2 text-sm font-medium text-white hover:bg-brand-600 disabled:opacity-50 transition-colors"
            >
              {copyEditAssignMutation.isPending ? 'Assigning…' : 'Assign'}
            </button>
            <button
              onClick={() => setCopyEditModal(null)}
              className="flex-1 rounded-lg border border-gray-300 px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50"
            >
              Cancel
            </button>
          </div>
        </Modal>
      )}

      {/* Editorial Decision Modal */}
      {decisionModal && (
        <Modal onClose={() => setDecisionModal(null)}>
          <div className="flex items-center justify-between mb-4">
            <h2 className="text-lg font-semibold text-gray-900">Editorial Decision</h2>
            <button onClick={() => setDecisionModal(null)} className="text-gray-400 hover:text-gray-600"><XCircle size={20} /></button>
          </div>
          <p className="text-sm text-gray-600 mb-4 truncate">{decisionModal.submissionTitle}</p>

          <div className="space-y-4">
            <div>
              <label htmlFor="decision-select" className="block text-sm font-medium text-gray-700 mb-1">Decision</label>
              <select
                id="decision-select"
                value={decision}
                onChange={e => setDecision(e.target.value as any)}
                className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-brand-500"
              >
                <option value="" disabled>Choose a decision…</option>
                {/* Only what the workflow allows here (at desk review: desk
                    reject; accepting there needs peer review first). */}
                {decisionsAt(workflowFor(decisionModal.workflowKey), decisionModal.currentStatus, decisionModal.revisionRound).map(d => (
                  <option key={d} value={d}>{DECISION_LABELS[d]}</option>
                ))}
              </select>
              {/* OBS-46: say where the paper stands against the round limit. */}
              {decisionModal.revisionRound >= MAX_REVISION_ROUNDS ? (
                <p className="mt-1.5 text-xs text-amber-700">
                  All {MAX_REVISION_ROUNDS} revision rounds are used, so no further revision can be asked for. Accept or reject.
                </p>
              ) : decisionModal.revisionRound === MAX_REVISION_ROUNDS - 1 && (decision === 'MINOR_REVISION' || decision === 'MAJOR_REVISION') ? (
                <p className="mt-1.5 text-xs text-amber-700">
                  This is the last revision round allowed ({MAX_REVISION_ROUNDS} of {MAX_REVISION_ROUNDS}). After it, the paper must be accepted or rejected. Consider saying so in the letter.
                </p>
              ) : null}
            </div>
            <div>
              <div className="mb-1 flex items-center justify-between">
                <label htmlFor="decision-notes" className="block text-sm font-medium text-gray-700">Letter to the author</label>
                {/* OBS-52: before review there are no reviews to draft from. */}
                {!DESK_REJECT_STAGES.includes(decisionModal.currentStatus) && (
                  <button
                    type="button" onClick={draftLetter} disabled={!decision || draftLetterM.isPending}
                    className="text-xs font-medium text-brand-600 hover:text-brand-700 disabled:text-gray-400"
                    title={decision ? undefined : 'Choose a decision first'}
                  >
                    {draftLetterM.isPending ? 'Drafting…' : 'Draft from the reviews'}
                  </button>
                )}
              </div>
              <textarea
                id="decision-notes"
                value={decisionNotes}
                onChange={e => setDecisionNotes(e.target.value)}
                rows={10}
                placeholder="Write to the author, or draft a letter from the reviews and edit it…"
                className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-brand-500"
              />
              <p className="mt-1 text-xs text-gray-500">
                {decisionNotes.trim()
                  ? 'This letter is emailed to the author with the decision, exactly as written here.'
                  : 'Without a letter, the author’s email says only the decision.'}
              </p>
            </div>
          </div>

          <div className="mt-6 flex gap-3">
            <button
              onClick={handleDecision}
              disabled={decisionMutation.isPending || !decision}
              className="flex-1 rounded-lg bg-brand-500 px-4 py-2 text-sm font-medium text-white hover:bg-brand-600 disabled:opacity-50 transition-colors"
            >
              {decisionMutation.isPending ? 'Saving…' : 'Record Decision'}
            </button>
            <button
              onClick={() => setDecisionModal(null)}
              className="flex-1 rounded-lg border border-gray-300 px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50"
            >
              Cancel
            </button>
          </div>
        </Modal>
      )}
      {returnModal && (
        <Modal onClose={() => setReturnModal(null)}>
          <div className="flex items-center justify-between mb-4">
            <h2 className="text-lg font-semibold text-gray-900">Return to author</h2>
            <button onClick={() => setReturnModal(null)} className="text-gray-400 hover:text-gray-600"><XCircle size={20} /></button>
          </div>
          <p className="text-sm text-gray-600 mb-2 truncate">{returnModal.submissionTitle}</p>
          <p className="text-xs text-gray-500 mb-3">
            The paper goes back to the author as a draft, before review. They are emailed what to change, and it doesn&apos;t count as a revision round.
          </p>
          <label htmlFor="return-reason" className="block text-sm font-medium text-gray-700 mb-1">What needs to change</label>
          <textarea
            id="return-reason" rows={5} value={returnReason} onChange={e => setReturnReason(e.target.value)}
            className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-brand-500"
          />
          <div className="mt-4 flex gap-3">
            <button
              onClick={guard(handleReturn)} disabled={!returnReason.trim() || advanceMutation.isPending || locked}
              className="flex-1 rounded-lg bg-brand-500 px-4 py-2 text-sm font-medium text-white hover:bg-brand-600 disabled:opacity-50 transition-colors"
            >
              {advanceMutation.isPending ? 'Returning…' : 'Return to author'}
            </button>
            <button
              onClick={() => setReturnModal(null)}
              className="flex-1 rounded-lg border border-gray-300 px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50"
            >
              Cancel
            </button>
          </div>
        </Modal>
      )}
      {/* Last, so it stacks above the modals it can be opened from. */}
      {ConfirmDialog}
    </div>
  )
}
