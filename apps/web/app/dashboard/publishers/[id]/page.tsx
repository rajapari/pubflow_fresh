'use client'

// One publisher's production setup. Everything here applies to all its
// journals; a journal can customise any part on its own Production Setup tab.
import React, { useState } from 'react'
import Link from 'next/link'
import { useParams } from 'next/navigation'
import { ArrowLeft, Pencil } from 'lucide-react'
import { toast } from 'sonner'
import { PRODUCTION_SECTION_LABELS, isSetupManager } from '@pubflow/types'
import { trpc } from '@/lib/trpc-client'
import { useAuth } from '@/hooks/useAuth'
import { Button } from '@/components/ui/Form'
import { useConfirm } from '@/components/ui/ConfirmDialog'
import { ProductionSettingsPanel } from '@/components/ui/ProductionSettingsPanel'
import { StyleProfilesPanel } from '@/components/ui/StyleProfilesPanel'
import { LayoutTemplatesPanel } from '@/components/ui/LayoutTemplatesPanel'
import { SetupFilesPanel } from '@/components/ui/SetupFilesPanel'
import { EmailTemplatesPanel } from '@/components/ui/EmailTemplatesPanel'
import { ToolsPanel } from '@/components/ui/ToolsPanel'

const TABS = [
  { key: 'settings',  label: 'Production settings' },
  { key: 'templates', label: 'Templates & style' },
  { key: 'files',     label: 'Files & branding' },
  { key: 'emails',    label: 'Emails' },
  { key: 'tools',     label: 'Tools' },
  { key: 'journals',  label: 'Journals' },
] as const
type Tab = typeof TABS[number]['key']

export default function PublisherSetupPage() {
  const { id } = useParams<{ id: string }>()
  const { user } = useAuth()
  const canEdit = !!user && isSetupManager(user.role)
  const publisherQ = trpc.publisher.byId.useQuery({ id }, { enabled: canEdit })
  const unassignedQ = trpc.publisher.unassignedJournals.useQuery(undefined, { enabled: canEdit })
  const renameM = trpc.publisher.rename.useMutation()
  const attachM = trpc.publisher.setJournalPublisher.useMutation()
  const { confirm, ConfirmDialog } = useConfirm()
  const [tab, setTab] = useState<Tab>('settings')
  const [renaming, setRenaming] = useState<string | null>(null)
  const [attachId, setAttachId] = useState('')

  if (user && !canEdit) {
    return <p className="py-8 text-sm text-gray-500">Publisher setup is managed by production editors and the editor-in-chief.</p>
  }
  if (publisherQ.isLoading) {
    return (
      <div className="flex justify-center py-24">
        <div className="h-6 w-6 animate-spin rounded-full border-2 border-brand-500 border-t-transparent" />
      </div>
    )
  }
  const p = publisherQ.data
  if (!p) return <p className="py-8 text-sm text-gray-500">Publisher not found.</p>
  const scope = { kind: 'publisher' as const, publisherId: p.id, publisherName: p.name }

  const refresh = () => { publisherQ.refetch(); unassignedQ.refetch() }

  const rename = async () => {
    if (!renaming) return
    try {
      await renameM.mutateAsync({ id: p.id, name: renaming.trim() })
      toast.success('Publisher renamed')
      setRenaming(null)
      refresh()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not rename')
    }
  }

  const attach = async () => {
    if (!attachId) return
    try {
      await attachM.mutateAsync({ publicationId: attachId, publisherId: p.id })
      toast.success('Journal attached — it now follows this publisher’s setup')
      setAttachId('')
      refresh()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not attach the journal')
    }
  }

  const detach = async (j: { id: string; title: string }) => {
    if (!(await confirm({
      title: `Detach ${j.title}?`,
      message: `${j.title} will stop following ${p.name}’s production setup and use the built-in defaults, except for anything customised on the journal itself.`,
      confirmLabel: 'Detach',
      danger: true,
    }))) return
    try {
      await attachM.mutateAsync({ publicationId: j.id, publisherId: null })
      toast.success('Journal detached')
      refresh()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not detach the journal')
    }
  }

  return (
    <div className="max-w-4xl space-y-6">
      {ConfirmDialog}
      <div>
        <Link href="/dashboard/publishers" className="mb-3 inline-flex items-center gap-1.5 text-sm text-gray-500 hover:text-gray-700">
          <ArrowLeft size={14} /> Publishers
        </Link>
        {renaming !== null ? (
          <div className="flex items-center gap-2">
            <input autoFocus value={renaming} maxLength={200} onChange={e => setRenaming(e.target.value)}
              className="rounded-lg border border-gray-300 px-3 py-1.5 text-lg font-semibold focus:outline-none focus:ring-2 focus:ring-brand-500" />
            <Button size="sm" onClick={rename} loading={renameM.isPending}>Save</Button>
            <Button size="sm" variant="secondary" onClick={() => setRenaming(null)}>Cancel</Button>
          </div>
        ) : (
          <h1 className="flex items-center gap-2 text-2xl font-semibold text-gray-900">
            {p.name}
            <button onClick={() => setRenaming(p.name)} className="rounded p-1 text-gray-400 hover:bg-gray-100 hover:text-gray-600" aria-label="Rename publisher">
              <Pencil size={15} />
            </button>
          </h1>
        )}
        <p className="mt-1 text-sm text-gray-500">
          {p.publications.length} journal{p.publications.length === 1 ? '' : 's'} follow this setup.
        </p>
      </div>

      <div className="flex gap-1 border-b border-gray-200">
        {TABS.map(t => (
          <button key={t.key} onClick={() => setTab(t.key)}
            className={`border-b-2 px-4 py-2.5 text-sm font-medium transition-colors ${tab === t.key ? 'border-brand-500 text-brand-600' : 'border-transparent text-gray-500 hover:text-gray-700'}`}>
            {t.label}
          </button>
        ))}
      </div>

      {tab === 'settings' && (
        <div className="rounded-xl border border-gray-200 bg-white">
          <ProductionSettingsPanel scope={{ publisherId: p.id }} canEdit={canEdit} />
        </div>
      )}

      {tab === 'templates' && (
        <div className="divide-y divide-gray-100 rounded-xl border border-gray-200 bg-white">
          <LayoutTemplatesPanel scope={scope} canEdit={canEdit} />
          <StyleProfilesPanel scope={scope} canEdit={canEdit} />
        </div>
      )}

      {tab === 'files' && (
        <div className="divide-y divide-gray-100 rounded-xl border border-gray-200 bg-white">
          <SetupFilesPanel scope={{ publisherId: p.id }} kind="LOGO" canEdit={canEdit} />
          <SetupFilesPanel scope={{ publisherId: p.id }} kind="AUTHOR_KIT" canEdit={canEdit} />
          <SetupFilesPanel scope={{ publisherId: p.id }} kind="FONT" canEdit={canEdit} />
          <SetupFilesPanel scope={{ publisherId: p.id }} kind="ICC_PROFILE" canEdit={canEdit} />
        </div>
      )}

      {tab === 'emails' && (
        <div className="rounded-xl border border-gray-200 bg-white">
          <EmailTemplatesPanel scope={scope} canEdit={canEdit} />
        </div>
      )}

      {tab === 'tools' && (
        <div className="rounded-xl border border-gray-200 bg-white">
          <ToolsPanel scope={scope} canEdit={canEdit} />
        </div>
      )}

      {tab === 'journals' && (
        <div className="space-y-4">
          {p.publications.length === 0 ? (
            <p className="rounded-xl border border-dashed border-gray-300 py-10 text-center text-sm text-gray-500">No journals attached yet.</p>
          ) : (
            <ul className="divide-y divide-gray-100 rounded-xl border border-gray-200 bg-white">
              {p.publications.map(j => (
                <li key={j.id} className="flex items-center justify-between gap-3 px-5 py-3 text-sm">
                  <div className="min-w-0">
                    <Link href={`/dashboard/publications/${j.id}`} className="font-medium text-gray-900 hover:text-brand-600">{j.title}</Link>
                    <p className="text-xs text-gray-500">
                      {j.issn ? `ISSN ${j.issn} · ` : ''}
                      {j.status !== 'ACTIVE' ? `${j.status.toLowerCase()} · ` : ''}
                      {j.overrides.length
                        ? `customises ${j.overrides.map(s => PRODUCTION_SECTION_LABELS[s]).join(', ')}`
                        : 'uses this publisher’s settings'}
                    </p>
                  </div>
                  <div className="flex shrink-0 gap-3 text-xs">
                    <Link href={`/dashboard/publications/${j.id}?tab=production`} className="text-brand-600 hover:underline">Journal setup</Link>
                    <button onClick={() => detach(j)} className="text-gray-500 hover:text-red-600">Detach</button>
                  </div>
                </li>
              ))}
            </ul>
          )}
          {(unassignedQ.data?.length ?? 0) > 0 && (
            <div className="flex items-end gap-3 rounded-xl border border-gray-200 bg-white p-4">
              <label className="flex-1 text-xs font-medium text-gray-700">
                Attach a journal that has no publisher
                <select value={attachId} onChange={e => setAttachId(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm font-normal focus:outline-none focus:ring-2 focus:ring-brand-500">
                  <option value="">Choose a journal…</option>
                  {unassignedQ.data!.map(j => <option key={j.id} value={j.id}>{j.title}</option>)}
                </select>
              </label>
              <Button onClick={attach} disabled={!attachId} loading={attachM.isPending}>Attach</Button>
            </div>
          )}
          <p className="text-xs text-gray-500">
            To move a journal from another publisher, detach it there first. A journal’s own customisations, templates and
            files stay with it when it moves.
          </p>
        </div>
      )}
    </div>
  )
}
