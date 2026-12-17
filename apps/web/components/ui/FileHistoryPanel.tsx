'use client'

// The manuscript's history (W2): every version with who saved it, in which
// role and at which stage, and how; any two compared paragraph by
// paragraph; an earlier one restored as a new version; and the file checked
// out so nobody else replaces it meanwhile.
import { useState } from 'react'
import { Lock, Unlock, GitCompare, RotateCcw } from 'lucide-react'
import { toast } from 'sonner'
import { trpc } from '@/components/providers'
import { Button } from '@/components/ui/Form'
import { ROLE_LABELS, formatDate } from '@/lib/utils'

const SOURCE: Record<string, string> = {
  upload: 'uploaded', editor: 'saved in the editor', restore: 'restored', copyedit: 'copy edit approved',
  correction: 'proof corrections applied', snapshot: 'copied for the next round', blank: 'started in the editor',
}
const words = (s: string | null) => (s ?? '').replace(/_/g, ' ').toLowerCase()

// What the panel shows of file.history (the inferred type is too deep).
type VersionRow = {
  id: string; version: number; isLatest: boolean; source: string | null; stage: string | null; savedByRole: string | null
  conflict: boolean; approvalStatus: string | null; diffStats: unknown; uploadedAt: string | Date
  uploadedBy: { firstName: string | null; lastName: string | null; email: string } | null
}
type History = { versions: VersionRow[]; lock: { holder: string; mine: boolean; until: string | Date } | null }

export function FileHistoryPanel({ submissionId, onChange }: { submissionId: string; onChange?: () => void }) {
  const utils = trpc.useUtils()
  const historyQ = trpc.file.history.useQuery({ submissionId }, { retry: false })
  const checkOutM = trpc.file.checkOut.useMutation()
  const checkInM = trpc.file.checkIn.useMutation()
  const restoreM = trpc.file.restore.useMutation()
  const [pick, setPick] = useState<string[]>([])
  const [compareIds, setCompareIds] = useState<{ fromId: string; toId: string } | null>(null)

  if (historyQ.error) return null
  const h = historyQ.data as History | undefined
  if (!h) return <div className="text-sm text-gray-500">Loading history…</div>

  const refresh = async () => { await utils.file.history.invalidate({ submissionId }); onChange?.() }
  const act = async (fn: () => Promise<unknown>, ok: string) => {
    try { await fn(); await refresh(); toast.success(ok) } catch (err) { toast.error(err instanceof Error ? err.message : 'Could not do that') }
  }
  const toggle = (id: string) => setPick(p => p.includes(id) ? p.filter(x => x !== id) : [...p.slice(-1), id])
  // Older first, newer second.
  const savedAt = (id: string): number => {
    const v = h.versions.find(x => x.id === id)
    return v ? new Date(v.uploadedAt).getTime() : 0
  }
  const ordered = (ids: string[]) => [...ids].sort((a, b) => savedAt(a) - savedAt(b))

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        {h.lock ? (
          <>
            <Lock size={14} className="text-amber-600" />
            <span className="text-gray-700">
              {h.lock.mine ? 'You have checked this file out' : `Checked out by ${h.lock.holder}`} until {new Date(h.lock.until).toLocaleTimeString()}.
            </span>
            <Button size="sm" variant="secondary" loading={checkInM.isPending}
              onClick={() => act(() => checkInM.mutateAsync({ submissionId }), 'Checked back in')}>
              <Unlock size={13} className="mr-1" /> Check in
            </Button>
            {h.lock.mine && <Button size="sm" variant="secondary" onClick={() => act(() => checkOutM.mutateAsync({ submissionId }), 'Check-out renewed for 30 minutes')}>Renew</Button>}
          </>
        ) : (
          <Button size="sm" variant="secondary" loading={checkOutM.isPending}
            onClick={() => act(() => checkOutM.mutateAsync({ submissionId }), 'Checked out for 30 minutes: nobody else can replace the file meanwhile')}>
            <Lock size={13} className="mr-1" /> Check out
          </Button>
        )}
        <Button size="sm" variant="secondary" disabled={pick.length !== 2}
          onClick={() => { const [fromId, toId] = ordered(pick); setCompareIds({ fromId: fromId!, toId: toId! }) }}>
          <GitCompare size={13} className="mr-1" /> Compare the two ticked
        </Button>
      </div>

      <ul className="divide-y divide-gray-100 rounded-lg border border-gray-100">
        {h.versions.map(v => {
          const who = v.uploadedBy ? ([v.uploadedBy.firstName, v.uploadedBy.lastName].filter(Boolean).join(' ') || v.uploadedBy.email) : 'PubFlow'
          const stats = v.diffStats as { added: number; removed: number } | null
          return (
            <li key={v.id} className="flex flex-wrap items-center gap-2 px-3 py-2 text-sm">
              <input type="checkbox" checked={pick.includes(v.id)} onChange={() => toggle(v.id)} aria-label={`Compare version ${v.version || 'kept apart'}`} />
              <span className="font-medium">{v.version ? `v${v.version}` : v.approvalStatus ? 'Proposed' : 'Kept apart'}</span>
              {v.isLatest && <span className="rounded bg-green-100 px-1.5 py-0.5 text-xs text-green-700">in use</span>}
              {v.conflict && <span className="rounded bg-amber-100 px-1.5 py-0.5 text-xs text-amber-800" title="Saved from an older version, or while someone else had it checked out: compare it with the version in use">not merged</span>}
              <span className="text-gray-600">
                {SOURCE[v.source ?? ''] ?? 'uploaded'} by {who}{v.savedByRole ? ` (${ROLE_LABELS[v.savedByRole] ?? words(v.savedByRole)})` : ''}
                {v.stage ? ` at ${words(v.stage)}` : ''}, {formatDate(v.uploadedAt)}
              </span>
              {stats && <span className="text-xs text-gray-500">+{stats.added} −{stats.removed} paragraphs</span>}
              {!v.isLatest && v.approvalStatus !== 'PENDING' && (
                <button type="button" className="ml-auto flex items-center gap-1 text-xs text-brand-600 hover:underline" disabled={restoreM.isPending}
                  onClick={() => act(() => restoreM.mutateAsync({ manuscriptId: v.id }), 'Restored as a new version')}>
                  <RotateCcw size={12} /> Restore
                </button>
              )}
            </li>
          )
        })}
      </ul>

      {compareIds && <Comparison fromId={compareIds.fromId} toId={compareIds.toId} onClose={() => setCompareIds(null)} />}
    </div>
  )
}

function Comparison({ fromId, toId, onClose }: { fromId: string; toId: string; onClose: () => void }) {
  const q = trpc.file.compare.useQuery({ fromId, toId }, { retry: false })
  return (
    <div className="rounded-lg border border-gray-200 p-3">
      <div className="mb-2 flex items-center justify-between text-sm">
        <span className="font-medium text-gray-800">
          {q.data ? `${q.data.stats.added} added, ${q.data.stats.removed} removed, ${q.data.stats.unchanged} unchanged paragraphs` : q.error ? q.error.message : 'Comparing…'}
        </span>
        <button type="button" className="text-xs text-gray-500 underline" onClick={onClose}>Close</button>
      </div>
      {q.data && (
        <div className="max-h-96 space-y-1 overflow-y-auto text-sm">
          {q.data.parts.map((p, i) => (
            <p key={i} className={p.op === 'added' ? 'rounded bg-green-50 px-2 text-green-900' : p.op === 'removed' ? 'rounded bg-red-50 px-2 text-red-900 line-through' : 'px-2 text-gray-500'}>
              {p.op === 'added' ? '+ ' : p.op === 'removed' ? '− ' : ''}{p.text}
            </p>
          ))}
          {q.data.truncated && <p className="text-xs text-gray-500">Only the first 5,000 paragraphs are shown.</p>}
        </div>
      )}
    </div>
  )
}
