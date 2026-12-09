'use client'

// Publishers: each one's production setup (settings, templates, files)
// applies to all its journals. Production editors, chief editors and admins.
import { useState } from 'react'
import Link from 'next/link'
import { Building2, Plus, Settings2 } from 'lucide-react'
import { toast } from 'sonner'
import { trpc } from '@/lib/trpc-client'
import { useAuth } from '@/hooks/useAuth'
import { isSetupManager } from '@pubflow/types'
import { Button } from '@/components/ui/Form'
import { formatDate } from '@/lib/utils'

export default function PublishersPage() {
  const { user } = useAuth()
  const allowed = !!user && isSetupManager(user.role)
  const listQ = trpc.publisher.list.useQuery(undefined, { enabled: allowed })
  const unassignedQ = trpc.publisher.unassignedJournals.useQuery(undefined, { enabled: allowed })
  const createM = trpc.publisher.create.useMutation()
  const [name, setName] = useState('')
  const [adding, setAdding] = useState(false)

  if (user && !allowed) {
    return <p className="py-8 text-sm text-gray-500">Publisher setup is managed by production editors and the editor-in-chief.</p>
  }

  const create = async (e: React.FormEvent) => {
    e.preventDefault()
    try {
      await createM.mutateAsync({ name: name.trim() })
      toast.success('Publisher added')
      setName(''); setAdding(false)
      listQ.refetch()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not add the publisher')
    }
  }

  const publishers = listQ.data ?? []

  return (
    <div className="max-w-4xl space-y-5">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold text-gray-900">Publishers</h1>
          <p className="mt-1 text-sm text-gray-500">
            Production setup for each publisher — colour and print specs, PDF preflight, XML/EPUB validation, licences,
            layout templates, copyediting style, fonts, logos and author kits. Every journal of a publisher uses these
            unless the journal customises them.
          </p>
        </div>
        {!adding && <Button onClick={() => setAdding(true)}><Plus size={14} /> New publisher</Button>}
      </div>

      {adding && (
        <form onSubmit={create} className="flex items-end gap-3 rounded-xl border border-brand-200 bg-brand-50/40 p-4">
          <label className="flex-1 text-xs font-medium text-gray-700">
            Publisher name
            <input autoFocus required minLength={2} maxLength={200} value={name} onChange={e => setName(e.target.value)}
              className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm font-normal focus:outline-none focus:ring-2 focus:ring-brand-500" />
          </label>
          <Button type="submit" loading={createM.isPending}>Add</Button>
          <Button type="button" variant="secondary" onClick={() => { setAdding(false); setName('') }}>Cancel</Button>
        </form>
      )}

      {listQ.isLoading ? (
        <div className="flex justify-center py-16">
          <div className="h-6 w-6 animate-spin rounded-full border-2 border-brand-500 border-t-transparent" />
        </div>
      ) : publishers.length === 0 ? (
        <div className="flex flex-col items-center rounded-xl border border-dashed border-gray-300 py-16 text-sm text-gray-500">
          <Building2 size={36} className="mb-3 text-gray-300" aria-hidden="true" />
          No publishers yet
        </div>
      ) : (
        <ul className="divide-y divide-gray-100 rounded-xl border border-gray-200 bg-white">
          {publishers.map(p => (
            <li key={p.id}>
              <Link href={`/dashboard/publishers/${p.id}`} className="flex items-center gap-4 px-5 py-4 hover:bg-gray-50">
                <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-brand-50">
                  <Building2 size={18} className="text-brand-600" />
                </div>
                <div className="min-w-0 flex-1">
                  <p className="font-medium text-gray-900">{p.name}</p>
                  <p className="text-xs text-gray-500">
                    {p._count.publications} journal{p._count.publications === 1 ? '' : 's'}
                    {' · '}
                    {p.productionProfile ? `settings updated ${formatDate(p.productionProfile.updatedAt)}` : 'using built-in production defaults'}
                    {p.setupFiles.length === 0 && ' · no logo'}
                  </p>
                </div>
                <span className="inline-flex items-center gap-1 text-xs font-medium text-brand-600">
                  <Settings2 size={13} /> Set up
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}

      {(unassignedQ.data?.length ?? 0) > 0 && (
        <p className="text-xs text-gray-500">
          {unassignedQ.data!.length} journal{unassignedQ.data!.length === 1 ? ' isn’t' : 's aren’t'} attached to a publisher
          and use the built-in defaults. Attach them from a publisher’s Journals tab.
        </p>
      )}
    </div>
  )
}
