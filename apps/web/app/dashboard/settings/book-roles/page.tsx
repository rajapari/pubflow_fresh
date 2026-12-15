'use client'

// Book and publisher roles (X5): who works on which publisher, series, book
// or chapter. A person's role is set on the Team page; here they are given
// the things they work on, and see nothing else. The editor-in-chief
// assigns anyone; a publisher manager, acquisitions editor, volume editor or
// project editor assigns the roles below them within their own reach.
import { useMemo, useState } from 'react'
import Link from 'next/link'
import { Plus, Trash2, Library } from 'lucide-react'
import { toast } from 'sonner'
import { trpc } from '@/components/providers'
import { useConfirm } from '@/components/ui/ConfirmDialog'
import { ROLE_LABELS } from '@/lib/utils'

type Scope = 'publisher' | 'series' | 'book' | 'chapter'
const SCOPE_LABEL: Record<Scope, string> = { publisher: 'Publisher', series: 'Series or book list', book: 'Book', chapter: 'Chapter or entry' }

const name = (u: { firstName: string | null; lastName: string | null; email: string }) =>
  u.firstName || u.lastName ? `${u.firstName ?? ''} ${u.lastName ?? ''}`.trim() : u.email

export default function BookRolesPage() {
  const rulesQ   = trpc.roleAssignment.rules.useQuery()
  const peopleQ  = trpc.roleAssignment.people.useQuery()
  const targetsQ = trpc.roleAssignment.targets.useQuery()
  const canList  = (rulesQ.data?.assignable.length ?? 0) > 0
  const listQ    = trpc.roleAssignment.list.useQuery(undefined, { enabled: canList })
  const assignM  = trpc.roleAssignment.assign.useMutation()
  const removeM  = trpc.roleAssignment.remove.useMutation()
  const { confirm, ConfirmDialog } = useConfirm()

  const [userId, setUserId]     = useState('')
  const [targetId, setTargetId] = useState('')

  const rules  = rulesQ.data?.roles ?? []
  const people = peopleQ.data ?? []
  const person = people.find(p => p.id === userId)
  const scope  = (rules.find(r => r.key === person?.role)?.scope ?? null) as Scope | null
  const t = targetsQ.data
  const options = useMemo(() => {
    if (!t || !scope) return []
    if (scope === 'publisher') return t.publishers.map(p => ({ id: p.id, label: p.name }))
    if (scope === 'series') return t.series.map(p => ({ id: p.id, label: p.title }))
    return (scope === 'book' ? t.books : t.chapters).map(w => ({ id: w.id, label: w.title }))
  }, [t, scope])

  async function handleAssign(e: React.FormEvent) {
    e.preventDefault()
    if (!scope) return
    const key = scope === 'publisher' ? 'publisherId' : scope === 'series' ? 'publicationId' : 'submissionId'
    try {
      await assignM.mutateAsync({ userId, [key]: targetId })
      toast.success('Assigned')
      setTargetId('')
      listQ.refetch()
    } catch (err: any) { toast.error(err.message ?? 'Could not assign') }
  }

  async function handleRemove(id: string, who: string) {
    if (!(await confirm({ title: 'Remove assignment', message: `${who} will no longer see this work.`, confirmLabel: 'Remove', danger: true }))) return
    try {
      await removeM.mutateAsync({ id })
      toast.success('Removed')
      listQ.refetch()
    } catch (err: any) { toast.error(err.message ?? 'Could not remove') }
  }

  return (
    <div className="space-y-6 max-w-4xl">
      {ConfirmDialog}
      <div>
        <h1 className="text-2xl font-semibold text-gray-900">Book roles</h1>
        <p className="mt-1 text-sm text-gray-500">
          Each of these people works only on what they are assigned here: a publisher, a series, a book (with its chapters) or a chapter.
          Give someone the role first on the <Link href="/dashboard/settings/users" className="text-brand-600 hover:underline">Team</Link> page.
        </p>
      </div>

      {canList && (
        <form onSubmit={handleAssign} className="flex flex-wrap items-end gap-3 rounded-xl border border-gray-200 bg-white p-4">
          <div className="flex-1 min-w-[14rem]">
            <label htmlFor="br-person" className="block text-xs font-medium text-gray-700 mb-1">Person</label>
            <select id="br-person" required value={userId} onChange={e => { setUserId(e.target.value); setTargetId('') }}
              className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-brand-500">
              <option value="">Choose…</option>
              {people.map(p => <option key={p.id} value={p.id}>{name(p)} · {ROLE_LABELS[p.role] ?? p.role}</option>)}
            </select>
          </div>
          <div className="flex-1 min-w-[14rem]">
            <label htmlFor="br-target" className="block text-xs font-medium text-gray-700 mb-1">{scope ? SCOPE_LABEL[scope] : 'Works on'}</label>
            <select id="br-target" required value={targetId} onChange={e => setTargetId(e.target.value)} disabled={!scope}
              className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-brand-500 disabled:bg-gray-50">
              <option value="">{scope ? 'Choose…' : 'Choose a person first'}</option>
              {options.map(o => <option key={o.id} value={o.id}>{o.label}</option>)}
            </select>
          </div>
          <button type="submit" disabled={assignM.isPending || !userId || !targetId}
            className="flex items-center gap-1.5 rounded-lg bg-brand-500 px-4 py-2 text-sm font-medium text-white hover:bg-brand-600 disabled:opacity-50">
            <Plus size={14} /> Assign
          </button>
        </form>
      )}

      {canList && (
        <div className="rounded-xl border border-gray-200 bg-white overflow-hidden">
          <div className="px-5 py-3 border-b border-gray-100">
            <h2 className="text-sm font-semibold text-gray-800">Assignments</h2>
          </div>
          {(listQ.data ?? []).length ? (
            <table className="w-full text-sm">
              <tbody className="divide-y divide-gray-50">
                {(listQ.data ?? []).map(r => {
                  const what = r.publisher?.name ?? r.publication?.title ?? r.submission?.title ?? '—'
                  return (
                    <tr key={r.id}>
                      <td className="px-5 py-2.5 text-gray-800">{name(r.user)}<span className="text-xs text-gray-400"> · {ROLE_LABELS[r.user.role] ?? r.user.role}</span></td>
                      <td className="px-5 py-2.5 text-gray-600">{what}</td>
                      <td className="px-5 py-2.5 text-right">
                        <button onClick={() => handleRemove(r.id, name(r.user))} className="text-gray-300 hover:text-red-500" title="Remove assignment" aria-label={`Remove ${name(r.user)} from ${what}`}>
                          <Trash2 size={14} />
                        </button>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          ) : <p className="px-5 py-4 text-sm text-gray-400">No one is assigned yet.</p>}
        </div>
      )}

      <div className="rounded-xl border border-gray-200 bg-white p-5">
        <div className="flex items-center gap-2 mb-3">
          <Library size={16} className="text-gray-400" />
          <h2 className="text-sm font-semibold text-gray-800">What each role does</h2>
        </div>
        <dl className="space-y-3 text-sm">
          {rules.map(r => (
            <div key={r.key}>
              <dt className="font-medium text-gray-800">{r.label} <span className="text-xs font-normal text-gray-400">· works on {SCOPE_LABEL[r.scope as Scope].toLowerCase()}</span></dt>
              <dd className="text-gray-600">{r.summary}</dd>
            </div>
          ))}
        </dl>
      </div>
    </div>
  )
}
