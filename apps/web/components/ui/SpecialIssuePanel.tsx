'use client'

// A special issue's call for papers (description, deadline, open/closed)
// and its guest editors. Guest editors handle only manuscripts submitted to
// this issue (never their own); the editor-in-chief still records decisions.
import React from 'react'
import { toast } from 'sonner'
import { trpc } from '@/lib/trpc-client'
import { Button } from '@/components/ui/Form'
import { formatDate } from '@/lib/utils'

interface Props {
  issue: {
    id: string; publishedAt?: string | Date | null
    description?: string | null; submissionDeadline?: string | Date | null; acceptingSubmissions?: boolean
    guestEditors?: { user: { id: string; firstName?: string | null; lastName?: string | null; email: string } }[]
    _count?: { targeted?: number }
  }
  canManage: boolean
  onChange: () => void
}

const day = (d?: string | Date | null) => (d ? new Date(d).toISOString().slice(0, 10) : '')

export function SpecialIssuePanel({ issue, canManage, onChange }: Props) {
  const [editing, setEditing] = React.useState(false)
  const [description, setDescription] = React.useState(issue.description ?? '')
  const [deadline, setDeadline] = React.useState(day(issue.submissionDeadline))
  const [accepting, setAccepting] = React.useState(!!issue.acceptingSubmissions)
  const [picked, setPicked] = React.useState('')
  const updateM = trpc.issue.update.useMutation()
  const guestsM = trpc.issue.setGuestEditors.useMutation()
  const candidatesQ = trpc.user.list.useQuery({ role: 'GUEST_EDITOR' }, { enabled: canManage })

  const current = issue.guestEditors?.map(g => g.user) ?? []
  const name = (u: { firstName?: string | null; lastName?: string | null; email: string }) =>
    u.firstName || u.lastName ? `${u.firstName ?? ''} ${u.lastName ?? ''}`.trim() : u.email
  const published = !!issue.publishedAt

  async function save() {
    try {
      await updateM.mutateAsync({
        id: issue.id, description: description.trim() || null,
        submissionDeadline: deadline ? new Date(`${deadline}T23:59:59Z`) : null,
        acceptingSubmissions: accepting,
      })
      toast.success('Call for papers saved'); setEditing(false); onChange()
    } catch (e) { toast.error(e instanceof Error ? e.message : 'Could not save') }
  }

  async function setGuests(ids: string[]) {
    try {
      await guestsM.mutateAsync({ issueId: issue.id, userIds: ids })
      toast.success('Guest editors updated'); setPicked(''); onChange()
    } catch (e) { toast.error(e instanceof Error ? e.message : 'Could not update guest editors') }
  }

  return (
    <div className="border-t border-gray-100 bg-amber-50/40 px-5 py-4 space-y-3 text-sm">
      {editing ? (
        <div className="space-y-2">
          <textarea rows={3} value={description} onChange={e => setDescription(e.target.value)} maxLength={5000}
            placeholder="Call for papers: scope and topics" aria-label="Call for papers"
            className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-brand-500" />
          <div className="flex flex-wrap items-center gap-4">
            <label className="flex items-center gap-2 text-xs text-gray-700">
              Submission deadline
              <input type="date" value={deadline} onChange={e => setDeadline(e.target.value)}
                className="rounded border border-gray-300 px-2 py-1 text-xs" />
            </label>
            <label className="flex items-center gap-2 text-xs text-gray-700">
              <input type="checkbox" checked={accepting} onChange={e => setAccepting(e.target.checked)} /> Accepting submissions
            </label>
          </div>
          <div className="flex gap-2">
            <Button size="sm" onClick={save} loading={updateM.isPending}>Save</Button>
            <Button size="sm" variant="secondary" onClick={() => setEditing(false)}>Cancel</Button>
          </div>
        </div>
      ) : (
        <div className="flex items-start justify-between gap-3">
          <div>
            <p className="text-gray-700 whitespace-pre-line">{issue.description || <span className="text-gray-400">No call for papers yet.</span>}</p>
            <p className="mt-1 text-xs text-gray-500">
              {issue.acceptingSubmissions ? 'Open to submissions' : 'Closed to submissions'}
              {issue.submissionDeadline && ` · deadline ${formatDate(issue.submissionDeadline)}`}
              {` · ${issue._count?.targeted ?? 0} submitted to it`}
            </p>
          </div>
          {!published && <Button size="sm" variant="secondary" onClick={() => setEditing(true)}>Edit call</Button>}
        </div>
      )}

      <div>
        <p className="text-xs font-medium uppercase tracking-wide text-gray-400 mb-1">Guest editors</p>
        <div className="flex flex-wrap items-center gap-2">
          {current.length === 0 && <span className="text-xs text-gray-400">None yet</span>}
          {current.map(u => (
            <span key={u.id} className="inline-flex items-center gap-1 rounded-full bg-white px-2.5 py-0.5 text-xs text-gray-700 border border-gray-200">
              {name(u)}
              {canManage && (
                <button onClick={() => setGuests(current.filter(c => c.id !== u.id).map(c => c.id))}
                  className="text-gray-400 hover:text-red-500" aria-label={`Remove ${name(u)}`}>×</button>
              )}
            </span>
          ))}
          {canManage && (
            <span className="inline-flex items-center gap-1">
              <select value={picked} onChange={e => setPicked(e.target.value)} aria-label="Add guest editor"
                className="rounded border border-gray-200 px-2 py-1 text-xs">
                <option value="">Add guest editor…</option>
                {(candidatesQ.data ?? []).filter((u: any) => !current.some(c => c.id === u.id)).map((u: any) => (
                  <option key={u.id} value={u.id}>{name(u)}</option>
                ))}
              </select>
              <Button size="sm" variant="secondary" disabled={!picked} loading={guestsM.isPending}
                onClick={() => setGuests([...current.map(c => c.id), picked])}>Add</Button>
            </span>
          )}
        </div>
        {canManage && !candidatesQ.isLoading && !candidatesQ.data?.length && (
          <p className="mt-1 text-xs text-gray-400">Invite people with the Guest Editor role on the Team page first.</p>
        )}
      </div>
    </div>
  )
}
