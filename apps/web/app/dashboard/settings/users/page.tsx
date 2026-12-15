'use client'

import { useState } from 'react'
import { UserPlus, Trash2, RefreshCw, ChevronDown, Mail } from 'lucide-react'
import { toast } from 'sonner'
import { trpc } from '@/components/providers'
import { useConfirm } from '@/components/ui/ConfirmDialog'

const BOOK_ROLE_OPTIONS = [
  { value: 'PUBLISHER_MANAGER',   label: 'Publisher Manager (one publisher)' },
  { value: 'ACQUISITIONS_EDITOR', label: 'Acquisitions Editor (series)' },
  { value: 'SERIES_EDITOR',       label: 'Series Editor (series)' },
  { value: 'VOLUME_EDITOR',       label: 'Volume Editor (edited volume)' },
  { value: 'CHAPTER_AUTHOR',      label: 'Chapter Author (chapter)' },
  { value: 'PROJECT_EDITOR',      label: 'Project Editor (book production)' },
  { value: 'INDEXER',             label: 'Indexer (book)' },
  { value: 'COVER_DESIGNER',      label: 'Cover Designer (book)' },
  { value: 'RIGHTS_PERMISSIONS_MANAGER', label: 'Rights and Permissions Manager (publisher)' },
  { value: 'ROYALTIES_MANAGER',   label: 'Royalties Manager (publisher)' },
] as const

const ROLE_OPTIONS = [
  { value: 'SECTION_EDITOR',  label: 'Section Editor' },
  { value: 'MANAGING_EDITOR', label: 'Managing Editor / Editorial Assistant' },
  { value: 'GUEST_EDITOR',    label: 'Guest Editor (special issues)' },
  { value: 'PRODUCTION_EDITOR', label: 'Production Editor' },
  { value: 'VENDOR_MANAGER',  label: 'Vendor Project Manager' },
  { value: 'COPY_EDITOR',     label: 'Copy Editor' },
  { value: 'ARTWORK_EDITOR',  label: 'Artwork Editor' },
  { value: 'TYPESETTER',      label: 'Typesetter' },
  { value: 'PROOF_READER',    label: 'Proof Reader / QC' },
  { value: 'RESEARCH_INTEGRITY_OFFICER', label: 'Research Integrity Officer' },
  { value: 'FINANCE_MANAGER', label: 'Finance / APC Manager' },
  { value: 'MARKETING_MANAGER', label: 'Marketing Manager' },
  { value: 'BOARD_MEMBER',    label: 'Board Member / Observer' },
  { value: 'PEER_REVIEWER',   label: 'Peer Reviewer' },
  { value: 'AUTHOR',          label: 'Author' },
  { value: 'CO_AUTHOR',       label: 'Co-author' },
  // Books and the publisher level (X5): each works only on what it is
  // given on Settings › Book roles.
  ...BOOK_ROLE_OPTIONS,
] as const

const ALL_ROLES = [
  { value: 'SUPER_ADMIN',     label: 'Super Admin' },
  { value: 'EDITOR_IN_CHIEF', label: 'Editor in Chief' },
  ...ROLE_OPTIONS.slice(0, 13),
  { value: 'PEER_REVIEWER',   label: 'Peer Reviewer' },
  { value: 'AUTHOR',          label: 'Author' },
  { value: 'CO_AUTHOR',       label: 'Co-author' },
  { value: 'READER',          label: 'Reader' },
  ...BOOK_ROLE_OPTIONS,
] as const

// Production roles that may belong to a vendor organisation (a vendor
// project manager must).
const VENDOR_ROLES: string[] = ['VENDOR_MANAGER', 'COPY_EDITOR', 'ARTWORK_EDITOR', 'TYPESETTER', 'PROOF_READER']

const STATUS_COLOR: Record<string, string> = {
  ACTIVE:    'bg-green-100 text-green-700',
  INVITED:   'bg-yellow-100 text-yellow-700',
  SUSPENDED: 'bg-red-100 text-red-600',
}

type InvitableRole = typeof ROLE_OPTIONS[number]['value']

export default function UsersPage() {
  const usersQ      = trpc.tenant.listUsers.useQuery({ status: undefined })
  const inviteM     = trpc.tenant.inviteUser.useMutation()
  const updateRoleM = trpc.tenant.updateUserRole.useMutation()
  const removeM     = trpc.tenant.removeUser.useMutation()
  const resendM     = trpc.tenant.resendInvite.useMutation()
  const affiliationM = trpc.tenant.updateUserAffiliation.useMutation()
  const vendorM     = trpc.tenant.setUserVendor.useMutation()
  const vendorsQ    = trpc.vendor.list.useQuery()
  const vendors     = vendorsQ.data ?? []

  const { confirm, ConfirmDialog } = useConfirm()
  const [showInvite, setShowInvite] = useState(false)
  const [inviteForm, setInviteForm] = useState({ email: '', role: 'AUTHOR' as InvitableRole, firstName: '', lastName: '', affiliation: '', vendorId: '' })

  async function handleInvite(e: React.FormEvent) {
    e.preventDefault()
    try {
      await inviteM.mutateAsync({
        email:     inviteForm.email,
        role:      inviteForm.role,
        firstName: inviteForm.firstName || undefined,
        lastName:  inviteForm.lastName  || undefined,
        affiliation: inviteForm.affiliation.trim() || undefined,
        vendorId:  VENDOR_ROLES.includes(inviteForm.role) && inviteForm.vendorId ? inviteForm.vendorId : undefined,
      })
      toast.success(`Invitation sent to ${inviteForm.email}`)
      setInviteForm({ email: '', role: 'AUTHOR', firstName: '', lastName: '', affiliation: '', vendorId: '' })
      setShowInvite(false)
      usersQ.refetch()
    } catch (err: any) {
      toast.error(err.message ?? 'Failed to send invitation')
    }
  }

  async function handleRoleChange(userId: string, role: string) {
    try {
      await updateRoleM.mutateAsync({ userId, role: role as any })
      toast.success('Role updated')
      usersQ.refetch()
    } catch (err: any) {
      toast.error(err.message ?? 'Failed to update role')
    }
  }

  async function handleRemove(userId: string, email: string) {
    if (!(await confirm({
      title: 'Remove User',
      message: `Remove ${email} from the organisation?`,
      confirmLabel: 'Remove',
      danger: true,
    }))) return
    try {
      await removeM.mutateAsync({ userId })
      toast.success('User removed')
      usersQ.refetch()
    } catch (err: any) {
      toast.error(err.message ?? 'Failed to remove user')
    }
  }

  async function handleAffiliation(userId: string, affiliation: string) {
    try {
      await affiliationM.mutateAsync({ userId, affiliation })
      toast.success('Affiliation saved')
      usersQ.refetch()
    } catch (err: any) {
      toast.error(err.message ?? 'Failed to save affiliation')
    }
  }

  async function handleVendor(userId: string, vendorId: string) {
    try {
      await vendorM.mutateAsync({ userId, vendorId: vendorId || null })
      toast.success(vendorId ? 'Moved to vendor' : 'Now in-house')
      usersQ.refetch()
    } catch (err: any) {
      toast.error(err.message ?? 'Failed to change vendor')
    }
  }

  async function handleResend(userId: string) {
    try {
      await resendM.mutateAsync({ userId })
      toast.success('Invitation resent')
    } catch (err: any) {
      toast.error(err.message ?? 'Failed to resend invitation')
    }
  }

  return (
    <div className="space-y-6 max-w-5xl">
      {ConfirmDialog}
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-semibold text-gray-900">Team Members</h1>
          <p className="mt-1 text-sm text-gray-500">Manage who has access to your organisation</p>
        </div>
        <button
          onClick={() => setShowInvite(!showInvite)}
          className="flex items-center gap-2 rounded-lg bg-brand-500 px-4 py-2 text-sm font-medium text-white hover:bg-brand-600 transition-colors"
        >
          <UserPlus size={15} /> Invite User
        </button>
      </div>

      {/* Invite form */}
      {showInvite && (
        <form onSubmit={handleInvite} className="rounded-xl border border-brand-200 bg-brand-50 p-5 space-y-4">
          <h2 className="text-sm font-semibold text-brand-900">Invite a new team member</h2>
          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-medium text-gray-700 mb-1">First name</label>
              <input value={inviteForm.firstName} onChange={e => setInviteForm(f => ({ ...f, firstName: e.target.value }))}
                placeholder="Jane" className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-brand-500" />
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-700 mb-1">Last name</label>
              <input value={inviteForm.lastName} onChange={e => setInviteForm(f => ({ ...f, lastName: e.target.value }))}
                placeholder="Smith" className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-brand-500" />
            </div>
          </div>
          <div>
            <label className="block text-xs font-medium text-gray-700 mb-1">Email address <span className="text-red-500">*</span></label>
            <input required type="email" value={inviteForm.email} onChange={e => setInviteForm(f => ({ ...f, email: e.target.value }))}
              placeholder="jane@university.edu" className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-brand-500" />
          </div>
          <div>
            <label className="block text-xs font-medium text-gray-700 mb-1">Affiliation</label>
            <input value={inviteForm.affiliation} onChange={e => setInviteForm(f => ({ ...f, affiliation: e.target.value }))}
              placeholder="Department of Biology, University of Example" maxLength={200}
              className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-brand-500" />
            <p className="mt-1 text-xs text-gray-500">
              Recommended for peer reviewers: reviewer suggestions use it to flag a shared institution with the authors.
            </p>
          </div>
          <div>
            <label className="block text-xs font-medium text-gray-700 mb-1">Role <span className="text-red-500">*</span></label>
            <select value={inviteForm.role} onChange={e => setInviteForm(f => ({ ...f, role: e.target.value as InvitableRole }))}
              className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-brand-500">
              {ROLE_OPTIONS.map(r => <option key={r.value} value={r.value}>{r.label}</option>)}
            </select>
          </div>
          {VENDOR_ROLES.includes(inviteForm.role) && (
            <div>
              <label className="block text-xs font-medium text-gray-700 mb-1">
                Vendor {inviteForm.role === 'VENDOR_MANAGER' && <span className="text-red-500">*</span>}
              </label>
              <select value={inviteForm.vendorId} required={inviteForm.role === 'VENDOR_MANAGER'}
                onChange={e => setInviteForm(f => ({ ...f, vendorId: e.target.value }))}
                className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-brand-500">
                <option value="">In-house (all journals)</option>
                {vendors.map(v => <option key={v.id} value={v.id}>{v.name}</option>)}
              </select>
              <p className="mt-1 text-xs text-gray-500">
                Vendor staff see and work on only the journals assigned to their vendor (Settings → Vendors).
              </p>
            </div>
          )}
          <div className="flex gap-3 pt-1">
            <button type="submit" disabled={inviteM.isPending}
              className="flex items-center gap-2 rounded-lg bg-brand-500 px-4 py-2 text-sm font-medium text-white hover:bg-brand-600 disabled:opacity-50">
              <Mail size={14} /> {inviteM.isPending ? 'Sending…' : 'Send Invitation'}
            </button>
            <button type="button" onClick={() => setShowInvite(false)}
              className="rounded-lg border border-gray-300 px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50">
              Cancel
            </button>
          </div>
        </form>
      )}

      {/* User table */}
      <div className="rounded-xl border border-gray-200 bg-white overflow-hidden">
        {usersQ.isLoading ? (
          <div className="flex justify-center py-12">
            <div className="h-5 w-5 animate-spin rounded-full border-2 border-brand-500 border-t-transparent" />
          </div>
        ) : !usersQ.data?.length ? (
          <div className="py-12 text-center text-sm text-gray-400">No users found.</div>
        ) : (
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-gray-100 bg-gray-50 text-left">
                <th className="px-4 py-3 text-xs font-medium text-gray-500">Name / Email</th>
                <th className="px-4 py-3 text-xs font-medium text-gray-500">Affiliation</th>
                <th className="px-4 py-3 text-xs font-medium text-gray-500">Status</th>
                <th className="px-4 py-3 text-xs font-medium text-gray-500">Role</th>
                <th className="px-4 py-3 text-xs font-medium text-gray-500">Vendor</th>
                <th className="px-4 py-3 text-xs font-medium text-gray-500"></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-50">
              {(usersQ.data as any[]).map((u: any) => (
                <tr key={u.id} className="hover:bg-gray-50">
                  <td className="px-4 py-3">
                    <div className="flex items-center gap-3">
                      <div className="flex h-8 w-8 items-center justify-center rounded-full bg-brand-100 text-xs font-semibold text-brand-600">
                        {u.firstName?.[0]?.toUpperCase() ?? u.email[0]?.toUpperCase()}
                      </div>
                      <div>
                        <p className="font-medium text-gray-900">
                          {u.firstName || u.lastName ? `${u.firstName ?? ''} ${u.lastName ?? ''}`.trim() : '—'}
                        </p>
                        <p className="text-xs text-gray-400">{u.email}</p>
                      </div>
                    </div>
                  </td>
                  <td className="px-4 py-3">
                    <AffiliationCell
                      value={u.affiliation ?? ''}
                      warn={u.role === 'PEER_REVIEWER'}
                      onSave={v => handleAffiliation(u.id, v)}
                    />
                  </td>
                  <td className="px-4 py-3">
                    <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${STATUS_COLOR[u.status] ?? 'bg-gray-100 text-gray-500'}`}>
                      {u.status}
                    </span>
                  </td>
                  <td className="px-4 py-3">
                    <select
                      value={u.role}
                      onChange={e => handleRoleChange(u.id, e.target.value)}
                      className="rounded border border-gray-200 px-2 py-1 text-xs focus:outline-none focus:ring-1 focus:ring-brand-500"
                    >
                      {ALL_ROLES.map(r => <option key={r.value} value={r.value}>{r.label}</option>)}
                    </select>
                  </td>
                  <td className="px-4 py-3">
                    {VENDOR_ROLES.includes(u.role) ? (
                      <select
                        value={u.vendorId ?? ''}
                        onChange={e => handleVendor(u.id, e.target.value)}
                        aria-label="Vendor"
                        className="rounded border border-gray-200 px-2 py-1 text-xs focus:outline-none focus:ring-1 focus:ring-brand-500"
                      >
                        {u.role !== 'VENDOR_MANAGER' && <option value="">In-house</option>}
                        {u.role === 'VENDOR_MANAGER' && !u.vendorId && <option value="">Choose…</option>}
                        {vendors.map(v => <option key={v.id} value={v.id}>{v.name}</option>)}
                      </select>
                    ) : <span className="text-xs text-gray-300">—</span>}
                  </td>
                  <td className="px-4 py-3">
                    <div className="flex items-center justify-end gap-2">
                      {u.status === 'INVITED' && (
                        <button
                          onClick={() => handleResend(u.id)}
                          disabled={resendM.isPending}
                          className="flex items-center gap-1 text-xs text-gray-400 hover:text-brand-600"
                          title="Resend invitation"
                        >
                          <RefreshCw size={12} /> Resend
                        </button>
                      )}
                      <button
                        onClick={() => handleRemove(u.id, u.email)}
                        className="text-gray-300 hover:text-red-500"
                        title="Remove user"
                      >
                        <Trash2 size={14} />
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  )
}

// Saves on blur or Enter, only when the value actually changed; Escape reverts.
function AffiliationCell({ value, warn, onSave }: { value: string; warn: boolean; onSave: (v: string) => void }) {
  const [draft, setDraft] = useState(value)
  const [prev, setPrev] = useState(value)
  if (value !== prev) { setPrev(value); setDraft(value) }
  const commit = () => { if (draft.trim() !== value) onSave(draft.trim()) }
  return (
    <input
      value={draft}
      onChange={e => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={e => {
        if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
        if (e.key === 'Escape') setDraft(value)
      }}
      maxLength={200}
      aria-label="Affiliation"
      placeholder={warn ? 'Missing: needed for conflict checks' : 'Not recorded'}
      title={draft}
      className={[
        'w-48 rounded border px-2 py-1 text-xs focus:outline-none focus:ring-1 focus:ring-brand-500',
        warn && !draft ? 'border-amber-300 placeholder:text-amber-600' : 'border-gray-200',
      ].join(' ')}
    />
  )
}
