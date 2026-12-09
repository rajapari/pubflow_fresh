'use client'

// Vendor organisations (outsourced production): create a vendor, assign
// whole journals to it, and see its staff. Vendor staff see and work on
// only the journals assigned here; people are moved into a vendor on the
// Team page.
import { useState } from 'react'
import Link from 'next/link'
import { Truck, Trash2, Plus } from 'lucide-react'
import { toast } from 'sonner'
import { trpc } from '@/components/providers'
import { useConfirm } from '@/components/ui/ConfirmDialog'
import { ROLE_LABELS } from '@/lib/utils'

export default function VendorsPage() {
  const vendorsQ  = trpc.vendor.list.useQuery()
  const journalsQ = trpc.publication.list.useQuery()
  const createM   = trpc.vendor.create.useMutation()
  const deleteM   = trpc.vendor.delete.useMutation()
  const assignM   = trpc.vendor.setJournalVendor.useMutation()
  const { confirm, ConfirmDialog } = useConfirm()
  const [name, setName]   = useState('')
  const [email, setEmail] = useState('')

  const vendors  = vendorsQ.data ?? []
  const journals = (journalsQ.data ?? []) as Array<{ id: string; title: string; vendorId?: string | null }>
  const vendorOf = new Map(vendors.flatMap(v => v.publications.map(p => [p.id, v.id] as const)))

  async function handleCreate(e: React.FormEvent) {
    e.preventDefault()
    try {
      await createM.mutateAsync({ name: name.trim(), contactEmail: email.trim() || undefined })
      toast.success('Vendor created')
      setName(''); setEmail('')
      vendorsQ.refetch()
    } catch (err: any) { toast.error(err.message ?? 'Failed to create vendor') }
  }

  async function handleDelete(id: string, vendorName: string) {
    if (!(await confirm({ title: 'Delete vendor', message: `Delete ${vendorName}? Its journals go back in-house.`, confirmLabel: 'Delete', danger: true }))) return
    try {
      await deleteM.mutateAsync({ id })
      toast.success('Vendor deleted')
      vendorsQ.refetch()
    } catch (err: any) { toast.error(err.message ?? 'Failed to delete vendor') }
  }

  async function handleAssign(publicationId: string, vendorId: string) {
    try {
      await assignM.mutateAsync({ publicationId, vendorId: vendorId || null })
      toast.success(vendorId ? 'Journal assigned to vendor' : 'Journal back in-house')
      vendorsQ.refetch()
    } catch (err: any) { toast.error(err.message ?? 'Failed to assign journal') }
  }

  return (
    <div className="space-y-6 max-w-4xl">
      {ConfirmDialog}
      <div>
        <h1 className="text-2xl font-semibold text-gray-900">Vendors</h1>
        <p className="mt-1 text-sm text-gray-500">
          Outsourced production. A vendor&apos;s project managers, copyeditors, typesetters and QC see only the journals assigned to it.
          Add people to a vendor on the <Link href="/dashboard/settings/users" className="text-brand-600 hover:underline">Team</Link> page.
        </p>
      </div>

      <form onSubmit={handleCreate} className="flex flex-wrap items-end gap-3 rounded-xl border border-gray-200 bg-white p-4">
        <div className="flex-1 min-w-[12rem]">
          <label className="block text-xs font-medium text-gray-700 mb-1">Vendor name</label>
          <input required value={name} onChange={e => setName(e.target.value)} maxLength={200}
            className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-brand-500" />
        </div>
        <div className="flex-1 min-w-[12rem]">
          <label className="block text-xs font-medium text-gray-700 mb-1">Contact email</label>
          <input type="email" value={email} onChange={e => setEmail(e.target.value)}
            className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-brand-500" />
        </div>
        <button type="submit" disabled={createM.isPending}
          className="flex items-center gap-1.5 rounded-lg bg-brand-500 px-4 py-2 text-sm font-medium text-white hover:bg-brand-600 disabled:opacity-50">
          <Plus size={14} /> Add vendor
        </button>
      </form>

      {vendors.map(v => (
        <div key={v.id} className="rounded-xl border border-gray-200 bg-white p-5">
          <div className="flex items-start justify-between">
            <div className="flex items-center gap-2">
              <Truck size={16} className="text-gray-400" />
              <h2 className="font-medium text-gray-900">{v.name}</h2>
              {v.contactEmail && <span className="text-xs text-gray-400">{v.contactEmail}</span>}
            </div>
            <button onClick={() => handleDelete(v.id, v.name)} className="text-gray-300 hover:text-red-500" title="Delete vendor">
              <Trash2 size={14} />
            </button>
          </div>
          <div className="mt-3 grid grid-cols-2 gap-4 text-sm">
            <div>
              <p className="text-xs font-medium uppercase tracking-wide text-gray-400 mb-1">Journals</p>
              {v.publications.length ? (
                <ul className="space-y-0.5">{v.publications.map(p => <li key={p.id} className="text-gray-700">{p.title}</li>)}</ul>
              ) : <p className="text-gray-400">None assigned</p>}
            </div>
            <div>
              <p className="text-xs font-medium uppercase tracking-wide text-gray-400 mb-1">Staff</p>
              {v.users.length ? (
                <ul className="space-y-0.5">
                  {v.users.map(u => (
                    <li key={u.id} className="text-gray-700">
                      {u.firstName || u.lastName ? `${u.firstName ?? ''} ${u.lastName ?? ''}`.trim() : u.email}
                      <span className="text-xs text-gray-400"> · {ROLE_LABELS[u.role] ?? u.role}</span>
                    </li>
                  ))}
                </ul>
              ) : <p className="text-gray-400">No staff yet</p>}
            </div>
          </div>
        </div>
      ))}

      <div className="rounded-xl border border-gray-200 bg-white overflow-hidden">
        <div className="px-5 py-3 border-b border-gray-100">
          <h2 className="text-sm font-semibold text-gray-800">Journal production</h2>
        </div>
        <table className="w-full text-sm">
          <tbody className="divide-y divide-gray-50">
            {journals.map(j => (
              <tr key={j.id}>
                <td className="px-5 py-2.5 text-gray-800">{j.title}</td>
                <td className="px-5 py-2.5 text-right">
                  <select value={vendorOf.get(j.id) ?? ''} onChange={e => handleAssign(j.id, e.target.value)}
                    aria-label={`Production for ${j.title}`}
                    className="rounded border border-gray-200 px-2 py-1 text-xs focus:outline-none focus:ring-1 focus:ring-brand-500">
                    <option value="">In-house</option>
                    {vendors.map(v => <option key={v.id} value={v.id}>{v.name}</option>)}
                  </select>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}
