'use client'

import React, { useEffect, useState } from 'react'
import { useParams, useRouter } from 'next/navigation'
import { reportState, type ReportState } from '@/lib/bot-report'
import { trpc } from '@/lib/trpc-client'
import { StatusBadge } from '@/components/ui/StatusBadge'
import { WorkflowTimeline } from '@/components/ui/WorkflowTimeline'
import { Button } from '@/components/ui/Form'
import { useConfirm, usePrompt } from '@/components/ui/ConfirmDialog'
import { FileUpload } from '@/components/ui/FileUpload'
import { BlindCopyPanel } from '@/components/ui/BlindCopyPanel'
import { IntegrityFindings } from '@/components/ui/IntegrityFindings'
import { AuthorQueries } from '@/components/ui/AuthorQueries'
import { PermissionFindings } from '@/components/ui/PermissionFindings'
import { ExtractedDetails } from '@/components/ui/ExtractedDetails'
import { toast } from 'sonner'
import Link from 'next/link'
import { formatDate, labelFor } from '@/lib/utils'
import { useAuth } from '@/hooks/useAuth'
import { hasMinRole, isEditorialStaff, isAuditViewer, isManuscriptApprover, isProductionManager, workflowFor, stageOf, type UserRole } from '@pubflow/types'
import { IntegrationCalls } from '@/components/ui/IntegrationCalls'
import { ToolRuns } from '@/components/ui/ToolRuns'
import { FileHistoryPanel } from '@/components/ui/FileHistoryPanel'

const APPROVAL_LABEL: Record<string, { text: string; tone: string }> = {
  PENDING:  { text: 'Waiting for approval', tone: 'bg-amber-100 text-amber-800' },
  APPROVED: { text: 'Approved', tone: 'bg-green-100 text-green-700' },
  DECLINED: { text: 'Declined', tone: 'bg-gray-100 text-gray-600' },
}

function ManuscriptVersionRow({ sub, ms, router, canApprove, onDecided }: {
  sub: any; ms: any; router: ReturnType<typeof useRouter>; canApprove: boolean; onDecided: () => void
}) {
  const downloadQ = trpc.submission.getManuscriptDownloadUrl.useQuery(
    { submissionId: sub.id, manuscriptId: ms.id },
    { enabled: false }
  )
  const decideM = trpc.submission.decideManuscriptVersion.useMutation()
  const [note, setNote] = useState('')
  const decide = async (approve: boolean) => {
    try {
      await decideM.mutateAsync({ manuscriptId: ms.id, approve, note: note.trim() || undefined })
      toast.success(approve ? 'Approved: this is now the manuscript in use' : 'Declined')
      onDecided()
    } catch (err: any) { toast.error(err.message ?? 'Could not record the decision') }
  }
  const approval = ms.approvalStatus ? APPROVAL_LABEL[ms.approvalStatus] : null
  const uploader = ms.uploadedBy ? ([ms.uploadedBy.firstName, ms.uploadedBy.lastName].filter(Boolean).join(' ') || ms.uploadedBy.email) : null
  const handleDownload = async () => {
    const result = await downloadQ.refetch()
    if (result.data?.url) window.open(result.data.url, '_blank')
    else toast.error('Could not get download link')
  }
  return (
    <div className="flex items-center justify-between p-3 border border-gray-100 rounded-lg">
      <div>
        <div className="flex items-center gap-3">
          <div className="font-medium">{ms.approvalStatus === 'PENDING' || ms.approvalStatus === 'DECLINED' ? 'New version' : `v${ms.version}`} {ms.isLatest ? <span className="text-xs text-gray-500">(latest)</span> : null}</div>
          <div className="text-sm text-gray-500">{ms.format}</div>
          {approval && <span className={`rounded px-1.5 py-0.5 text-xs ${approval.tone}`}>{approval.text}</span>}
        </div>
        <div className="text-sm text-gray-500">Uploaded {ms.uploadedAt ? formatDate(ms.uploadedAt) : '—'}{uploader ? ` by ${uploader}` : ''}</div>
        {ms.decisionNote && <div className="text-sm text-gray-500">Note: {ms.decisionNote}</div>}
        {ms.approvalStatus === 'PENDING' && canApprove && (
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <input value={note} onChange={e => setNote(e.target.value)} maxLength={2000} placeholder="Note to the author (optional)"
              aria-label="Note to the author" className="min-w-[16rem] rounded border border-gray-200 px-2 py-1 text-sm" />
            <Button size="sm" onClick={() => decide(true)} loading={decideM.isPending}>Approve</Button>
            <Button size="sm" variant="secondary" onClick={() => decide(false)} disabled={decideM.isPending}>Decline</Button>
          </div>
        )}
      </div>
      <div className="flex items-center gap-2">
        <Button size="sm" variant="secondary" onClick={handleDownload} loading={downloadQ.isFetching}>↓</Button>
        <Button size="sm" onClick={() => router.push(`/dashboard/submissions/${sub.id}/edit`)}>Open</Button>
      </div>
    </div>
  )
}

// Every bot report (screeningReport/similarityReport/complianceReport/
// dataAvailabilityReport/licenseReport) is a loosely-shaped JSON blob
// written by apps/worker's editorial/compliance processors — see those for
// the authoritative field list per report. All of them carry `status` and
// What the compliance bots list as missing, in words.
const MISSING_LABELS: Record<string, string> = {
  ethicsStatement: 'ethics statement', fundingStatement: 'funding statement', coiStatement: 'conflict of interest statement',
  licenseType: 'licence', copyrightAgreedAt: 'copyright agreement',
  trialRegistrationNumber: 'trial registration',
}

// `ranAt`; this is just the color for whichever status string shows up.
// Written out in full: Tailwind can't see class names built at run time.
const REPORT_TONE = {
  green: 'bg-green-100 text-green-700', amber: 'bg-amber-100 text-amber-700',
  red: 'bg-red-100 text-red-700', gray: 'bg-gray-100 text-gray-700',
} as const

function ReportStatusPill({ state }: { state: ReportState }) {
  return (
    <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ${REPORT_TONE[state.tone]}`}>
      {state.label}
    </span>
  )
}

const REFERENCE_PROBLEMS: Array<[string, string, string]> = [
  ['retracted', 'Retracted', 'text-red-600'],
  ['bad-doi', 'DOI does not exist', 'text-red-600'],
  ['mismatch', 'DOI leads to another work', 'text-amber-700'],
  ['not-found', 'Not found in Crossref (often books, reports or websites)', 'text-gray-600'],
  ['unchecked', 'Could not be checked', 'text-gray-600'],
]

// What the reference check found, worst first.
function ReferenceFindings({ report }: { report: any }) {
  const [open, setOpen] = useState(false)
  const bad = report.references.filter((r: any) => r.result !== 'ok' && r.result !== 'doi-found')
  return (
    <div className="mt-1.5 text-xs text-gray-600 space-y-1">
      <p>
        {report.total} reference{report.total === 1 ? '' : 's'}, {(report.counts.ok ?? 0) + (report.counts['doi-found'] ?? 0)} confirmed
        {report.counts['doi-found'] > 0 && ` (${report.counts['doi-found']} could have a DOI added)`}
        {report.notChecked > 0 && `; the last ${report.notChecked} were not checked`}
      </p>
      {REFERENCE_PROBLEMS.filter(([k]) => report.counts[k] > 0).map(([k, label, tone]) => (
        <p key={k} className={tone}><span className="font-medium">{label}:</span> {report.counts[k]}</p>
      ))}
      {report.missingReferences?.length > 0 && <p className="text-amber-700"><span className="font-medium">Cited but not listed:</span> {report.missingReferences.join(', ')}</p>}
      {report.uncitedReferences?.length > 0 && <p><span className="font-medium">Listed but never cited:</span> {report.uncitedReferences.join(', ')}</p>}
      {bad.length > 0 && (
        <>
          <button onClick={() => setOpen(!open)} className="font-medium text-blue-600 hover:underline">{open ? 'Hide details' : 'Show details'}</button>
          {open && (
            <ul className="space-y-2 border-l-2 border-gray-100 pl-2">
              {REFERENCE_PROBLEMS.flatMap(([k, , tone]) => bad.filter((r: any) => r.result === k).map((r: any) => (
                <li key={r.n}>
                  <p className="break-words">{r.n}. {r.text}</p>
                  {r.note && <p className={tone}>{r.note}</p>}
                </li>
              )))}
            </ul>
          )}
        </>
      )}
    </div>
  )
}

function RecheckReferences({ submissionId }: { submissionId: string }) {
  const m = trpc.editorial.recheckReferences.useMutation()
  return (
    <button
      disabled={m.isPending}
      onClick={async () => {
        try { await m.mutateAsync({ submissionId }); toast.success('Reference check started. Refresh in a minute or two to see the results.') }
        catch (e) { toast.error(e instanceof Error ? e.message : 'Could not start the check') }
      }}
      className="text-xs font-medium text-blue-600 hover:underline disabled:opacity-50"
    >
      Check references again
    </button>
  )
}

function RecheckIntegrity({ submissionId }: { submissionId: string }) {
  const m = trpc.editorial.recheckIntegrity.useMutation()
  return (
    <button
      disabled={m.isPending}
      onClick={async () => {
        try { await m.mutateAsync({ submissionId }); toast.success('Check started. Refresh in a minute or two to see the results.') }
        catch (e) { toast.error(e instanceof Error ? e.message : 'Could not start the check') }
      }}
      className="text-xs font-medium text-blue-600 hover:underline disabled:opacity-50"
    >
      Check text and images again
    </button>
  )
}

function BotReportSection({ title, report }: { title: string; report: any }) {
  if (!report) return null
  const { ranAt, ...rest } = report
  const state = reportState(report)!
  return (
    <div className="border-t border-gray-100 pt-3 first:border-t-0 first:pt-0">
      <div className="flex items-center justify-between">
        <h4 className="text-xs font-semibold text-gray-700">{title}</h4>
        <ReportStatusPill state={state} />
      </div>
      {state.reason && <p className="mt-1 text-xs text-gray-500">{state.reason}</p>}

      {/* Screening triage */}
      {rest.scopeFit && (
        <div className="mt-1.5 text-xs text-gray-600 space-y-1">
          <p><span className="font-medium">Scope:</span> {rest.scopeFit} — {rest.scopeReason}</p>
          {rest.recommendation && <p><span className="font-medium">Recommendation:</span> {rest.recommendation.replace(/-/g, ' ')}</p>}
          {rest.qualityFlags?.length > 0 && <p><span className="font-medium">Quality flags:</span> {rest.qualityFlags.join('; ')}</p>}
          {rest.integrityFlags?.length > 0 && <p className="text-red-600"><span className="font-medium">Integrity flags:</span> {rest.integrityFlags.join('; ')}</p>}
        </div>
      )}

      {/* Similarity score */}
      {rest.score && (
        <div className="mt-1.5 text-xs text-gray-600 space-y-1">
          <p><span className="font-medium">Similarity score:</span> {rest.score.aggregatedScore ?? '—'}%</p>
          {rest.matches?.length > 0 && <p>{rest.matches.length} matching source{rest.matches.length === 1 ? '' : 's'} found</p>}
        </div>
      )}

      {rest.picturesChecked !== undefined && <IntegrityFindings report={rest} />}
      {rest.references && <ReferenceFindings report={rest} />}

      {/* Compliance (ethics) / data-availability / license completeness */}
      {rest.missing?.length > 0 && (
        <p className="mt-1.5 text-xs text-red-600"><span className="font-medium">Missing:</span> {rest.missing.map((m: string) => MISSING_LABELS[m] ?? m).join(', ')}</p>
      )}
      {rest.fromManuscript?.length > 0 && (
        <p className="mt-1 text-xs text-gray-600"><span className="font-medium">Taken from the manuscript:</span> {rest.fromManuscript.map((m: string) => MISSING_LABELS[m] ?? m).join(', ')}. Not yet confirmed in the submission form.</p>
      )}
      {rest.concerns?.length > 0 && (
        <p className="mt-1 text-xs text-amber-700"><span className="font-medium">AI concerns:</span> {rest.concerns.join('; ')}</p>
      )}
      {rest.links && (
        <div className="mt-1.5 text-xs text-gray-600 space-y-0.5">
          {rest.links.map((l: any, i: number) => (
            <p key={i} className={l.ok ? 'text-gray-500' : 'text-red-600'}>
              {l.ok ? '✓' : '✗'} {l.url}{!l.ok && l.error ? ` — ${l.error}` : ''}
            </p>
          ))}
        </div>
      )}

      {ranAt && <p className="mt-1.5 text-[11px] text-gray-400">Ran {formatDate(ranAt)}</p>}
    </div>
  )
}

const CHASEABLE = ['INVITED', 'ACCEPTED', 'IN_PROGRESS', 'OVERDUE']

function RemindButton({ reviewId, lastSent, onDone }: { reviewId: string; lastSent?: string | null; onDone: () => void }) {
  const remindM = trpc.review.remind.useMutation()
  return (
    <div className="mt-2 flex items-center gap-2">
      <Button size="sm" variant="secondary" loading={remindM.isPending}
        onClick={async () => {
          try { await remindM.mutateAsync({ reviewId }); toast.success('Reminder sent'); onDone() }
          catch (e) { toast.error(e instanceof Error ? e.message : 'Could not send reminder') }
        }}>Send reminder</Button>
      {lastSent && <span className="text-xs text-gray-400">Last reminder {formatDate(lastSent)}</span>}
    </div>
  )
}

const RESPONSE_STYLE: Record<string, string> = {
  CONFIRMED: 'bg-green-100 text-green-700', DECLINED: 'bg-red-100 text-red-700',
}

// Co-authors confirm or decline authorship from their own dashboard; the
// author and the editors see where each one stands. The corresponding author
// also decides here who may open or edit the paper.
function AuthorshipPanel({ submissionId, canManage, isDraft }: { submissionId: string; canManage: boolean; isDraft: boolean }) {
  const q = trpc.coauthor.statusFor.useQuery({ submissionId }, { retry: false })
  const setAccessM = trpc.coauthor.setAccess.useMutation()
  if (!q.data || q.data.length === 0) return null
  const setAccess = async (email: string, level: 'NONE' | 'VIEW' | 'EDIT') => {
    try {
      await setAccessM.mutateAsync({ submissionId, email, level })
      toast.success(level === 'NONE' ? 'Access removed' : level === 'EDIT' ? 'They can now edit this paper' : 'They can now view this paper')
    } catch (e) { toast.error(e instanceof Error ? e.message : 'Could not change their access') }
    await q.refetch()
  }
  return (
    <div className="bg-white rounded-lg p-6 shadow">
      <h3 className="text-sm text-gray-600 mb-3">Co-authors</h3>
      {canManage && (
        <p className="mb-3 text-xs text-gray-500">
          Choose who can open this paper. With edit access they can also change the manuscript, upload files and check the proof. Only you can submit or withdraw it.
        </p>
      )}
      <ul className="space-y-2">
        {q.data.map(c => (
          <li key={c.email} className="text-sm">
            <div className="flex items-center justify-between gap-2">
              <span className="truncate text-gray-800">{c.name || c.email}</span>
              {/* Nobody is asked to confirm until the paper is submitted. */}
              {!(isDraft && !c.response) && (
                <span className={`shrink-0 rounded-full px-2 py-0.5 text-xs font-medium ${RESPONSE_STYLE[c.response ?? ''] ?? 'bg-gray-100 text-gray-600'}`}>
                  {c.response ? labelFor(c.response) : 'Awaiting'}
                </span>
              )}
            </div>
            {canManage && c.response !== 'DECLINED' && (
              <select
                aria-label={`Access for ${c.name || c.email}`}
                value={c.access ?? 'NONE'}
                disabled={setAccessM.isPending}
                onChange={e => { void setAccess(c.email, e.target.value as 'NONE' | 'VIEW' | 'EDIT') }}
                className="mt-1 w-full rounded-lg border border-gray-300 px-2 py-1 text-xs focus:outline-none focus:ring-2 focus:ring-brand-500"
              >
                <option value="NONE">No access</option>
                <option value="VIEW">Can view</option>
                <option value="EDIT">Can edit</option>
              </select>
            )}
            {!canManage && c.access && (
              <p className="mt-0.5 text-xs text-gray-500">{c.access === 'EDIT' ? 'Can edit' : 'Can view'}</p>
            )}
            {canManage && c.access && !c.hasAccount && (
              <p className="mt-0.5 text-xs text-amber-700">No account with this email yet. Ask the editorial office to invite them.</p>
            )}
            {c.note && <p className="mt-0.5 text-xs text-gray-500">{c.note}</p>}
          </li>
        ))}
      </ul>
    </div>
  )
}

const WITHDRAWABLE = ['DRAFT', 'SUBMITTED', 'DESK_REVIEW', 'PEER_REVIEW', 'REVISION_REQUIRED', 'REVISED']

const RECOMMENDATION_LABELS: Record<string, { label: string; color: string }> = {
  ACCEPT: { label: 'Accept', color: 'green' },
  MINOR_REVISION: { label: 'Minor revision', color: 'blue' },
  MAJOR_REVISION: { label: 'Major revision', color: 'amber' },
  REJECT: { label: 'Reject', color: 'red' },
}

export default function SubmissionDetailPage() {
  const params = useParams()
  const router = useRouter()
  const submissionId = params.id as string
  const { user } = useAuth()

  const submissionQ = trpc.submission.byId.useQuery({ id: submissionId }) as any
  const versionsQ = trpc.submission.getManuscriptVersions.useQuery({ submissionId }, { enabled: !!submissionId }) as any
  const reviewsQ = trpc.review.listForSubmission.useQuery({ submissionId }, { enabled: !!submissionId && !!user && !user.vendorId }) as any
  const workflowQ = trpc.submission.getWorkflowHistory.useQuery({ id: submissionId }, { enabled: !!submissionId }) as any

  const [responseText, setResponseText] = useState('')

  const submitMutation = trpc.submission.submit.useMutation()
  const withdrawMutation = trpc.submission.withdraw.useMutation()
  const { confirm, ConfirmDialog } = useConfirm()
  const { prompt, PromptDialog } = usePrompt()
  const [showUpload, setShowUpload] = useState(false)

  const createBlankMutation = trpc.submission.createBlankManuscript.useMutation()
  // A fresh document with this stage's starting headings (the full book
  // after the proposal, a volume editor's introduction).
  const handleStartDocument = async () => {
    if (!(await confirm({
      title: 'Start a new document',
      message: 'Open a new document in the online editor, with headings to start from? Your earlier files stay in the version history.',
      confirmLabel: 'Start',
    }))) return
    try {
      await createBlankMutation.mutateAsync({ submissionId })
      router.push(`/dashboard/submissions/${submissionId}/edit`)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not start a document')
    }
  }

  const handleSubmit = async () => {
    const revising = sub?.status === 'REVISION_REQUIRED'
    if (revising && !responseText.trim() && !(await confirm({
      title: 'No response to the reviewers',
      message: 'You have not written a response to the reviewers. Send the revision without one?',
      confirmLabel: 'Send without a response',
    }))) return
    if (!(await confirm({
      title: revising ? 'Submit your revision' : 'Submit for review',
      message: revising
        ? "Send the revised manuscript to the editors? You can't change it again unless they ask for another revision."
        : "Send this manuscript to the editorial team? You can't edit it again until revisions are requested.",
      confirmLabel: revising ? 'Submit revision' : 'Submit',
    }))) return
    try {
      await submitMutation.mutateAsync({ id: submissionId, ...(revising ? { responseToReviewers: responseText } : {}) })
      toast.success(revising ? 'Revision sent to the editors' : 'Submission sent for editorial review')
      await Promise.all([submissionQ.refetch(), reviewsQ.refetch(), workflowQ.refetch()])
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to submit'
      toast.error(message)
    }
  }

  // While the reviewers' anonymized copy is being made, refresh until it lands.
  const latestVersion = (versionsQ.data as any[] | undefined)?.find((v: any) => v.isLatest)
  const blindPending = (latestVersion?.anonymization as { status?: string } | null)?.status === 'pending'
  useEffect(() => {
    if (!blindPending) return
    const t = setTimeout(() => { void versionsQ.refetch() }, 3000)
    return () => clearTimeout(t)
  }, [blindPending, versionsQ.dataUpdatedAt]) // eslint-disable-line react-hooks/exhaustive-deps

  const handleWithdraw = async () => {
    const reason = await prompt({
      title: 'Withdraw this submission?',
      message: "It leaves the editorial workflow for good and any open peer reviews are cancelled. This can't be undone.",
      label: 'Reason (optional — shared with the editors and reviewers)',
      confirmLabel: 'Withdraw submission',
    })
    if (reason === null) return
    try {
      await withdrawMutation.mutateAsync({ id: submissionId, reason: reason.trim() || undefined })
      toast.success('Submission withdrawn')
      await Promise.all([submissionQ.refetch(), reviewsQ.refetch(), workflowQ.refetch()])
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to withdraw')
    }
  }

  const handleUploadComplete = async () => {
    await Promise.all([submissionQ.refetch(), versionsQ.refetch(), reviewsQ.refetch()])
    setShowUpload(false)
  }

  if (submissionQ.isLoading) return <div className="p-8">Loading...</div>
  if (submissionQ.error?.data?.code === 'FORBIDDEN') return <div className="p-8 text-red-600">No access</div>
  if (submissionQ.error) return <div className="p-8 text-red-600">Error loading submission</div>
  if (!submissionQ.data) return <div className="p-8">Submission not found</div>

  const sub = submissionQ.data
  const isAuthor = !!user && sub.authorId === user.id
  const isDraft = sub.status === 'DRAFT'
  // What the corresponding author lets this co-author do (null for anyone else).
  const myAccess = (sub.myAccess ?? null) as 'VIEW' | 'EDIT' | null
  const coAuthorEdits = myAccess === 'EDIT'
  // Same rule as submission.withdraw: before acceptance, by the author or the editor-in-chief.
  const canWithdraw = WITHDRAWABLE.includes(sub.status)
    && (isAuthor || (!!user && hasMinRole(user.role as UserRole, 'EDITOR_IN_CHIEF')))
  const isEditorial = isEditorialStaff(user?.role)
  // Book stages where the author writes the full text (X4): manuscript
  // delivery, the editing rounds, a volume editor's front matter. The draft
  // and journal revisions have their own panels.
  const stageNow = stageOf(workflowFor(sub.workflowKey), sub.status)
  const bookWriting = !!stageNow?.authorWrites && !['DRAFT', 'REVISION_REQUIRED', 'REVISED'].includes(sub.status)
    && (isAuthor || coAuthorEdits)
  // Vendor staff work on production only: no reviews, decisions or reports.
  const isVendor = !!user?.vendorId

  return (
    <div className="max-w-6xl mx-auto py-8 grid grid-cols-3 gap-6">
      {ConfirmDialog}
      {PromptDialog}
      <div className="col-span-2 space-y-6">
        <div className="bg-white rounded-lg p-6 shadow">
          <div className="flex items-start justify-between">
            <div>
              <h1 className="text-2xl font-bold text-gray-900">{sub.title}</h1>
              <p className="text-sm text-gray-600 mt-1">{sub.publication?.title ?? 'No publication'}</p>
              {/* The workflow it follows (X4); a part links to its book or set. */}
              <p className="text-xs text-gray-400 mt-0.5">
                {workflowFor(sub.workflowKey).name}
                {sub.parentId && <> · <Link href={`/dashboard/submissions/${sub.parentId}`} className="text-brand-600 hover:underline">part of a book</Link></>}
              </p>
            </div>
            <div className="text-right">
              <StatusBadge status={sub.status} />
              <p className="text-xs text-gray-500 mt-2">
                Submitted: {sub.submittedAt ? formatDate(sub.submittedAt) : '—'}
                {(sub as { revisedAt?: string | null }).revisedAt && <> · Revised: {formatDate((sub as { revisedAt: string }).revisedAt)}</>}
              </p>
              {/* OBS-28: the DOI the article was registered under. */}
              {sub.doi && (
                <p className="mt-1 text-xs text-gray-500">
                  DOI: <a href={`https://doi.org/${sub.doi}`} target="_blank" rel="noopener noreferrer" className="font-mono text-brand-600 hover:underline">{sub.doi}</a>
                </p>
              )}
              {/* Its files, at what this person may do with them now (W1). */}
              <Link href={`/dashboard/workspace/${sub.id}`} className="mt-2 inline-block text-xs font-medium text-brand-600 hover:text-brand-700">Open in the workspace →</Link>
              {/* Figures can be added or replaced after submitting; nothing used to link here. */}
              {isAuthor && ['DRAFT', 'SUBMITTED', 'REVISION_REQUIRED', 'ACCEPTED', 'ARTWORK_PROCESSING'].includes(sub.status) && (
                <Link href={`/dashboard/submissions/${sub.id}/assets`} className="ml-4 mt-2 inline-block text-xs font-medium text-brand-600 hover:text-brand-700">Figures and other files →</Link>
              )}
            </div>
          </div>

          {isDraft && isAuthor && (
            <div className="mt-4 flex gap-2">
              <Button onClick={() => router.push(`/dashboard/submissions/${sub.id}/edit`)}>Edit manuscript</Button>
              <Button variant="secondary" onClick={handleSubmit} loading={submitMutation.isPending}>Submit</Button>
            </div>
          )}

          {myAccess && (
            <p className="mt-4 rounded-lg bg-blue-50 px-3 py-2 text-sm text-blue-800">
              {coAuthorEdits
                ? 'You are a co-author with edit access. Only the corresponding author can submit or withdraw this paper.'
                : 'You are a co-author with view access.'}
            </p>
          )}

          {isDraft && coAuthorEdits && latestVersion && (
            <div className="mt-4">
              <Button onClick={() => router.push(`/dashboard/submissions/${sub.id}/edit`)}>Edit manuscript</Button>
            </div>
          )}

          {canWithdraw && (
            <div className="mt-4 border-t border-gray-100 pt-4">
              <button type="button" onClick={handleWithdraw} disabled={withdrawMutation.isPending}
                className="text-sm font-medium text-red-600 hover:text-red-700 disabled:opacity-50">
                {withdrawMutation.isPending ? 'Withdrawing…' : 'Withdraw submission'}
              </button>
            </div>
          )}

          {/* Same roles proofReview.listForSubmission allows. */}
          {['TYPESETTING', 'PROOF_REVIEW', 'APPROVED', 'PUBLISHED'].includes(sub.status)
            && (isAuthor || myAccess || ['EDITOR_IN_CHIEF', 'SECTION_EDITOR', 'PRODUCTION_EDITOR', 'VENDOR_MANAGER', 'SUPER_ADMIN', 'PROOF_READER'].includes(user?.role ?? '')) && (
            <div className="mt-4">
              <Link href={`/dashboard/submissions/${sub.id}/proof-review`}
                className="inline-flex items-center gap-1.5 rounded-lg bg-violet-50 px-3 py-1.5 text-sm font-medium text-violet-700 hover:bg-violet-100">
                Proof review →
              </Link>
            </div>
          )}
        </div>

        {isAuthor && <ExtractedDetails sub={sub} />}

        {sub.status !== 'DRAFT' && (isAuthor || myAccess || isEditorial) && <AuthorQueries submissionId={sub.id} holdsPaper={sub.status === 'COPY_EDITING'} />}

        <div className="bg-white rounded-lg p-6 shadow">
          <h2 className="text-lg font-semibold text-gray-900 mb-4">Manuscript Versions</h2>

          {versionsQ.isLoading ? (
            <div>Loading versions...</div>
          ) : (
            <div className="space-y-3">
              {(versionsQ.data && versionsQ.data.length > 0) ? (
                versionsQ.data.map((ms: any) => (
                  <ManuscriptVersionRow key={ms.id} sub={sub} ms={ms} router={router}
                    canApprove={isManuscriptApprover(user?.role) && ms.uploadedById !== user?.id && sub.authorId !== user?.id}
                    onDecided={() => { void versionsQ.refetch() }} />
                ))
              ) : (
                <div className="p-4 text-sm text-gray-600">No manuscript versions uploaded yet.</div>
              )}
            </div>
          )}
        </div>

        {/* W2: every version, compare, restore, check-out. */}
        {sub.status !== 'DRAFT' && (versionsQ.data?.length ?? 0) > 0 && (
          <div className="bg-white rounded-lg p-6 shadow">
            <h2 className="text-lg font-semibold text-gray-900 mb-4">History</h2>
            <FileHistoryPanel submissionId={sub.id} onChange={() => { void versionsQ.refetch() }} />
          </div>
        )}

        {sub.publication?.doubleBlindReview && latestVersion && isEditorial && (
          <BlindCopyPanel manuscript={latestVersion} onChange={() => { void versionsQ.refetch() }} />
        )}

        {!isVendor && <div className="bg-white rounded-lg p-6 shadow">
          <h2 className="text-lg font-semibold text-gray-900 mb-4">Peer Reviews</h2>

          {reviewsQ.isLoading ? (
            <div>Loading reviews...</div>
          ) : (reviewsQ.data && reviewsQ.data.length > 0) ? (
            <div className="space-y-4">
              {reviewsQ.data.map((r: any) => (
                <div key={r.id} className="p-4 border border-gray-100 rounded-lg">
                  <div className="flex justify-between items-start">
                    <div>
                      <div className="flex items-center gap-3">
                        <div className="text-sm font-medium">{r.reviewer ? `${r.reviewer.firstName} ${r.reviewer.lastName}` : 'Anonymous'}</div>
                        <div className={`ml-2 inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium bg-${(RECOMMENDATION_LABELS[r.recommendation]?.color ?? 'gray')}-100 text-${(RECOMMENDATION_LABELS[r.recommendation]?.color ?? 'gray')}-700`}>{RECOMMENDATION_LABELS[r.recommendation]?.label ?? r.recommendation}</div>
                      </div>
                      <div className="text-xs text-gray-500">
                        {r.status === 'SUBMITTED'
                          ? <>Submitted: {r.submittedAt ? formatDate(r.submittedAt) : '—'}</>
                          : r.status === 'DECLINED'
                            ? <>Declined{r.declinedAt ? `: ${formatDate(r.declinedAt)}` : ''}</>
                            : <>
                                Due: {r.dueAt ? formatDate(r.dueAt) : 'no due date'}
                                {r.dueAt && new Date(r.dueAt) < new Date() && (
                                  <span className="ml-2 rounded-full bg-red-100 px-2 py-0.5 font-medium text-red-700">Overdue</span>
                                )}
                              </>}
                      </div>
                      {isEditorial && r.status === 'DECLINED' && (
                        <div className="mt-1 text-xs text-gray-600">Reason: {r.declineReason || <em className="text-gray-400">none given</em>}</div>
                      )}
                    </div>
                    <div className="flex items-center gap-1.5 text-sm text-gray-500">
                      Status: <StatusBadge status={r.status} />
                    </div>
                  </div>

                  <div className="mt-3">
                    <div className="text-sm text-gray-700 mb-2"><strong>Comments for authors:</strong></div>
                    <div className="prose max-w-none text-sm text-gray-800">{r.comments || <em className="text-gray-500">No public comments</em>}</div>
                  </div>

                  {isEditorial && CHASEABLE.includes(r.status) && (
                    <RemindButton reviewId={r.id} lastSent={r.lastReminderSentAt} onDone={() => { void reviewsQ.refetch() }} />
                  )}

                  {isEditorial && r.qualityReport?.issues?.length > 0 && (
                    <div className="mt-3 rounded border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800">
                      <p className="font-medium">Before relying on this review (editors only)</p>
                      <ul className="mt-1 list-disc pl-5">
                        {r.qualityReport.issues.map((i: { message: string }, n: number) => <li key={n}>{i.message}</li>)}
                      </ul>
                    </div>
                  )}

                  {r.confidentialNotes && (
                    <div className="mt-3 bg-gray-50 border border-gray-100 p-3 rounded">
                      <div className="text-sm text-gray-600 font-medium">Confidential comments (editors only)</div>
                      <div className="text-sm text-gray-700 mt-2">{r.confidentialNotes}</div>
                    </div>
                  )}
                </div>
              ))}
            </div>
          ) : (
            <div className="p-4 text-sm text-gray-600">No reviews available.</div>
          )}
        </div>}

        {bookWriting && (
          <div className="bg-white rounded-lg p-6 shadow space-y-4">
            <div>
              <h3 className="text-lg font-semibold">Write the manuscript</h3>
              <p className="text-sm text-gray-500 mt-1">
                Write in the online editor (Word-compatible; download as Word or OpenDocument at any time) or upload a file.
                Each save is kept as a version.
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              {latestVersion && (
                <Button onClick={() => router.push(`/dashboard/submissions/${sub.id}/edit`)}>Open in the online editor</Button>
              )}
              {stageNow?.startsManuscript && isAuthor && (
                <Button variant="secondary" loading={createBlankMutation.isPending} onClick={handleStartDocument}>
                  Start a new document in the editor
                </Button>
              )}
            </div>
            <FileUpload submissionId={sub.id} onUploadComplete={async () => { await handleUploadComplete() }} />
          </div>
        )}

        {/* OBS-51: the author of a draft can upload too (only a co-author with edit access could). */}
        {(['REVISION_REQUIRED', 'DRAFT'].includes(sub.status) && (isAuthor || coAuthorEdits)) && (
          <div className="bg-white rounded-lg p-6 shadow">
            <h3 className="text-lg font-semibold mb-4">{isDraft ? 'Upload Manuscript' : 'Upload Revised Manuscript'}</h3>
            <FileUpload submissionId={sub.id} onUploadComplete={async () => { await handleUploadComplete() }} />
            {sub.status === 'REVISION_REQUIRED' && isAuthor && (() => {
              // The decision kept the reviewed version as a snapshot; a
              // revision is anything uploaded or saved after it.
              const revised = !!latestVersion && latestVersion.source !== 'snapshot'
              return (
                <div className="mt-4 border-t border-gray-100 pt-4">
                  {/* OBS-28: the author answers the reviewers with the revision. */}
                  <label htmlFor="response-to-reviewers" className="block text-sm font-medium text-gray-700">Response to the reviewers</label>
                  <p className="mb-1 text-xs text-gray-500">Say how you dealt with each comment. The editors and reviewers see it with the revision, so if the review is anonymous, leave your name out.</p>
                  <textarea
                    id="response-to-reviewers" rows={6} maxLength={50_000}
                    value={responseText} onChange={e => setResponseText(e.target.value)}
                    className="mb-3 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-brand-500"
                  />
                <div className="flex items-center gap-3">
                  <Button onClick={handleSubmit} loading={submitMutation.isPending} disabled={!revised}>Submit revision</Button>
                  <p className="text-xs text-gray-500">
                    {revised
                      ? `Version ${latestVersion.version} will be sent to the editors.`
                      : 'Upload your revised manuscript first.'}
                  </p>
                </div>
                </div>
              )
            })()}
          </div>
        )}
      </div>

      <aside className="col-span-1 space-y-6">
        {(isAuthor || (!isDraft && (isEditorial || user?.role === 'RESEARCH_INTEGRITY_OFFICER'))) && (
          <AuthorshipPanel submissionId={sub.id} canManage={isAuthor} isDraft={isDraft} />
        )}

        <div className="bg-white rounded-lg p-6 shadow">
          <h3 className="text-sm text-gray-600 mb-2">Status</h3>
          <div className="flex items-center justify-between">
            <StatusBadge status={sub.status} />
            {!isVendor && <div className="text-sm text-gray-500">{sub.reviews?.length ?? 0} review{(sub.reviews?.length ?? 0) === 1 ? '' : 's'}</div>}
          </div>
        </div>

        <div className="bg-white rounded-lg p-6 shadow">
          {workflowQ.isLoading ? (
            <p className="text-gray-500">Loading...</p>
          ) : workflowQ.data ? (
            <WorkflowTimeline steps={workflowQ.data} />
          ) : <div className="text-sm text-gray-500">No workflow history yet.</div>}
          {user && isAuditViewer(user.role) && sub.authorId !== user.id && (
            <Link href={`/dashboard/settings/audit?submissionId=${sub.id}`} className="mt-3 inline-block text-xs text-brand-600 hover:underline">
              Full audit trail: every change and tool run →
            </Link>
          )}
        </div>

        {user && (isEditorial || isProductionManager(user.role)) && <IntegrationCalls submissionId={sub.id} />}
        {user && (isEditorial || isProductionManager(user.role)) && <ToolRuns submissionId={sub.id} />}

        {!isVendor && (sub as { responseToReviewers?: string | null }).responseToReviewers && (
          <div className="bg-white rounded-lg p-6 shadow">
            <h3 className="text-sm text-gray-600 mb-2">Response to the reviewers</h3>
            <p className="whitespace-pre-wrap text-sm text-gray-700">{(sub as { responseToReviewers: string }).responseToReviewers}</p>
          </div>
        )}

        {!isVendor && <div className="bg-white rounded-lg p-6 shadow">
          <h3 className="text-sm text-gray-600 mb-3">Decisions</h3>
          {sub.decisions && sub.decisions.length > 0 ? (
            <div className="space-y-3 text-sm">
              {sub.decisions.map((d: any) => (
                <div key={d.id} className="p-3 border border-gray-100 rounded">
                  <div className="text-sm font-medium">{labelFor(d.decision)}</div>
                  <div className="text-xs text-gray-500">By {d.editor?.firstName} {d.editor?.lastName} on {formatDate(d.createdAt)}</div>
                  {d.notes && <div className="mt-2 text-sm text-gray-700">{d.notes}</div>}
                </div>
              ))}
            </div>
          ) : (
            <div className="text-sm text-gray-500">No decisions yet.</div>
          )}
        </div>}

        {/* Advisory AI/bot output — editorial and production staff only.
            Not the author (pre-decision assessment) and not a reviewer
            (same blind-review confidentiality as the decisions card above). */}
        {!isAuthor && !isVendor && user?.role !== 'PEER_REVIEWER' &&
          (sub.screeningReport || sub.similarityReport || sub.referenceReport || sub.integrityReport || sub.complianceReport || sub.dataAvailabilityReport || sub.licenseReport || sub.permissionsReport) && (
          <div className="bg-white rounded-lg p-6 shadow">
            <h3 className="text-sm text-gray-600 mb-3">Bot Checks</h3>
            <div className="space-y-3">
              <BotReportSection title="Screening triage" report={sub.screeningReport} />
              <BotReportSection title="Similarity check" report={sub.similarityReport} />
              <BotReportSection title="References" report={sub.referenceReport} />
              {sub.referenceReport && isEditorial && <RecheckReferences submissionId={sub.id} />}
              <BotReportSection title="Text and images" report={sub.integrityReport} />
              {sub.integrityReport && isEditorial && <RecheckIntegrity submissionId={sub.id} />}
              <BotReportSection title="Ethics & compliance" report={sub.complianceReport} />
              <BotReportSection title="Data/code availability" report={sub.dataAvailabilityReport} />
              <BotReportSection title="License completeness" report={sub.licenseReport} />
              <BotReportSection title="Figure permissions" report={sub.permissionsReport && { ...sub.permissionsReport, items: undefined }} />
              {sub.permissionsReport?.items && <PermissionFindings submissionId={sub.id} items={sub.permissionsReport.items} onChange={() => { void submissionQ.refetch() }} />}
            </div>
          </div>
        )}

        {!isVendor && sub.apcReport && (sub.apcReport as { status?: string }).status !== 'skipped' && (
          <div className="bg-white rounded-lg p-6 shadow">
            <h3 className="text-sm text-gray-600 mb-3">Article Processing Charge</h3>
            {(() => {
              const apc = sub.apcReport as {
                status: string; amountCents?: number; currency?: string; hostedInvoiceUrl?: string
              }
              const APC_LABELS: Record<string, { label: string; color: string }> = {
                invoiced:        { label: 'Invoiced — awaiting payment', color: 'amber' },
                paid:            { label: 'Paid', color: 'green' },
                payment_failed:  { label: 'Payment failed', color: 'red' },
                void:            { label: 'Voided', color: 'gray' },
                uncollectible:   { label: 'Uncollectible', color: 'red' },
                error:           { label: 'Invoicing error', color: 'red' },
              }
              const info = APC_LABELS[apc.status] ?? { label: apc.status, color: 'gray' }
              return (
                <div className="space-y-2 text-sm">
                  <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium bg-${info.color}-100 text-${info.color}-700`}>
                    {info.label}
                  </span>
                  {apc.amountCents != null && apc.currency && (
                    <p className="text-gray-600">
                      {(apc.amountCents / 100).toFixed(2)} {apc.currency.toUpperCase()}
                    </p>
                  )}
                  {apc.hostedInvoiceUrl && (
                    <a href={apc.hostedInvoiceUrl} target="_blank" rel="noopener noreferrer"
                      className="text-brand-600 hover:underline text-xs">
                      View Stripe invoice →
                    </a>
                  )}
                </div>
              )
            })()}
          </div>
        )}
      </aside>
    </div>
  )
}
