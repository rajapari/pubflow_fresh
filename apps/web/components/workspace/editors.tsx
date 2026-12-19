'use client'

// The editor plugins of the workspace shell (W1), by the ids the registry
// gives (packages/types/src/editors.ts). Each one opens one kind of file at
// the level the shell passes in; the full editors replace these as their
// items arrive (W3 to W16).
import React from 'react'
import Link from 'next/link'
import { Download } from 'lucide-react'
import type { Access, EditorId } from '@pubflow/types'
import { trpc } from '@/lib/trpc-client'
import { Button } from '@/components/ui/Form'
import { OnlyOfficeEditor } from '@/components/ui/OnlyOfficeEditor'
import { ContentMasterPanel } from '@/components/ui/ContentMasterPanel'
import { ProofWorkbench } from '@/components/workspace/ProofWorkbench'
import { formatBytes, formatDate, labelFor } from '@/lib/utils'
import { toast } from 'sonner'

export type OpenedFile = {
  work: { id: string; title: string; status: string; workflowKey: string | null; publication: string | null; own: boolean }
  file: string; access: Access; editor: EditorId; editorLabel: string; inBrowser: Access; fullEditor: string | null
  count: number; items: unknown
}
type EditorProps = { opened: OpenedFile }

const Empty = ({ children }: { children: React.ReactNode }) => (
  <div className="rounded-lg border border-dashed border-gray-300 bg-white p-8 text-center text-sm text-gray-500">{children}</div>
)

function OnlyOffice({ opened }: EditorProps) {
  // The online editor opens in the matrix's mode (W19): editing, tracked
  // changes only, comments only, or reading.
  const q = trpc.submission.getManuscriptEditorUrl.useQuery({ submissionId: opened.work.id }, { retry: false })
  if (q.error) return <Empty>{q.error.message}</Empty>
  if (!q.data) return <Empty>Opening the editor…</Empty>
  const d = q.data as { onlyofficeUrl: string; config: any; token: string }
  return (
    <div className="h-full min-h-[480px]">
      <OnlyOfficeEditor key={`${opened.work.id}-${opened.access}`} onlyofficeUrl={d.onlyofficeUrl} config={d.config} token={d.token} />
    </div>
  )
}

function ManuscriptFile({ opened }: EditorProps) {
  const m = opened.items as { version: number; format: string; fileSizeBytes: number; uploadedAt: string } | null
  const dl = trpc.submission.getManuscriptDownloadUrl.useQuery({ submissionId: opened.work.id }, { enabled: false })
  if (!m) return <Empty>No manuscript has been uploaded yet.</Empty>
  return (
    <div className="space-y-4 rounded-lg border border-gray-200 bg-white p-6 text-sm">
      <p className="text-gray-800">Version {m.version} · {labelFor(m.format)} · {formatBytes(m.fileSizeBytes)} · saved {formatDate(m.uploadedAt)}</p>
      <p className="text-gray-500">This kind of file does not open in the browser yet.
        {opened.access === 'edit' ? ' Download it, make your changes, and upload the new version from History on the right.' : ''}</p>
      <Button onClick={async () => { const r = await dl.refetch(); if (r.data?.url) window.open(r.data.url, '_blank'); else toast.error('Could not download it') }}>
        <Download size={14} className="mr-1" /> Download
      </Button>
    </div>
  )
}

function Master({ opened }: EditorProps) {
  return <ContentMasterPanel submissionId={opened.work.id} />
}

type AssetItem = { id: string; filename: string; assetType: string; figureLabel: string | null; caption: string | null; altText: string | null; status: string; url: string | null }
function Images({ opened }: EditorProps) {
  const items = (opened.items ?? []) as AssetItem[]
  if (!items.length) return <Empty>{opened.file === 'cover' ? 'No cover has been uploaded yet.' : 'No figures have been uploaded yet.'}</Empty>
  return (
    <div className="space-y-3">
      <ul className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
        {items.map(a => (
          <li key={a.id} className="overflow-hidden rounded-lg border border-gray-200 bg-white">
            <div className="flex h-48 items-center justify-center bg-gray-50">
              {a.url ? <img src={a.url} alt={a.altText ?? a.filename} className="max-h-48 max-w-full object-contain" /> : <span className="text-xs text-gray-400">No preview</span>}
            </div>
            <div className="p-3 text-xs">
              <p className="font-medium text-gray-800">{a.figureLabel ?? a.filename}</p>
              {a.caption && <p className="mt-0.5 text-gray-500">{a.caption}</p>}
              <p className="mt-1 text-gray-400">{labelFor(a.status)}</p>
            </div>
          </li>
        ))}
      </ul>
      {opened.access === 'edit' && opened.file === 'artwork' && (
        <Link href={`/dashboard/submissions/${opened.work.id}/assets`} className="text-sm font-medium text-brand-600 hover:text-brand-700">Upload, replace or approve figures →</Link>
      )}
    </div>
  )
}

type Round = { id: string; status: string; createdAt: string; mine: boolean; reviewer: string }
function Proof({ opened }: EditorProps) {
  const rounds = (opened.items ?? []) as Round[]
  const [pick, setPick] = React.useState<string | null>(null)
  const current = pick ?? rounds.find(r => r.mine)?.id ?? rounds[0]?.id ?? null
  if (!rounds.length) return <Empty>No proof round has been sent{opened.work.own ? ' to you' : ''} yet.</Empty>
  return (
    <div className="flex h-full flex-col gap-2">
      {rounds.length > 1 && (
        <select value={current ?? ''} onChange={e => setPick(e.target.value)} className="w-fit rounded-md border border-gray-300 px-2 py-1 text-sm">
          {rounds.map(r => <option key={r.id} value={r.id}>{r.reviewer}{r.mine ? ' (you)' : ''} · {labelFor(r.status)} · {formatDate(r.createdAt)}</option>)}
        </select>
      )}
      {current && <div className="min-h-0 flex-1 overflow-hidden rounded-lg border border-gray-200 bg-white"><ProofWorkbench key={current} reviewId={current} height="h-full" /></div>}
    </div>
  )
}

type TemplateItem = { id: string; name: string; targetEngine: string; status: string; isDefault: boolean; version: number; scope: string }
function Templates({ opened }: EditorProps) {
  const items = (opened.items ?? []) as TemplateItem[]
  if (!items.length) return <Empty>No page template applies to this work yet.</Empty>
  return (
    <ul className="divide-y divide-gray-100 rounded-lg border border-gray-200 bg-white text-sm">
      {items.map(t => (
        <li key={t.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
          <span className="font-medium text-gray-800">{t.name}</span>
          <span className="text-xs text-gray-500">{labelFor(t.targetEngine)} · v{t.version} · for the {t.scope}</span>
          {t.isDefault && <span className="rounded-full bg-brand-50 px-2 py-0.5 text-xs text-brand-700">Default</span>}
          <span className="text-xs text-gray-400">{labelFor(t.status)}</span>
        </li>
      ))}
    </ul>
  )
}

type EpubItem = { id: string; status: string; version: number; createdAt: string; url: string | null; errorMessage: string | null; validation: string | null }
const VALIDATION: Record<string, { text: string; cls: string }> = {
  pass: { text: 'Passed validation', cls: 'bg-green-100 text-green-700' },
  warn: { text: 'Passed with warnings', cls: 'bg-amber-100 text-amber-700' },
  fail: { text: 'Failed validation', cls: 'bg-red-100 text-red-700' },
  error: { text: 'Validation could not run', cls: 'bg-red-100 text-red-700' },
  pending: { text: 'Being validated', cls: 'bg-gray-100 text-gray-600' },
}
function Epub({ opened }: EditorProps) {
  const items = (opened.items ?? []) as EpubItem[]
  if (!items.length) return <Empty>No ebook has been made yet.</Empty>
  return (
    <ul className="divide-y divide-gray-100 rounded-lg border border-gray-200 bg-white text-sm">
      {items.map(o => (
        <li key={o.id} className="flex items-center gap-3 px-4 py-3">
          <span className="text-gray-800">Version {o.version}</span>
          <span className="text-xs text-gray-500">{o.status === 'COMPLETED' ? 'Made' : labelFor(o.status)} · {formatDate(o.createdAt)}</span>
          {o.validation && VALIDATION[o.validation] && (
            <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${VALIDATION[o.validation]!.cls}`}>{VALIDATION[o.validation]!.text}</span>
          )}
          {o.status === 'FAILED' && o.errorMessage && <span className="truncate text-xs text-red-600" title={o.errorMessage}>{o.errorMessage}</span>}
          {o.url && <a href={o.url} className="ml-auto text-xs font-medium text-brand-600 hover:text-brand-700">Download</a>}
        </li>
      ))}
    </ul>
  )
}

type Details = { title: string; abstract: string | null; keywords: string[]; coAuthors: Array<{ name?: string; email?: string; affiliation?: string }> }
function Metadata({ opened }: EditorProps) {
  const d = opened.items as Details
  return (
    <div className="space-y-4 rounded-lg border border-gray-200 bg-white p-6 text-sm">
      <div><p className="text-xs font-medium uppercase text-gray-400">Title</p><p className="mt-1 text-gray-900">{d.title}</p></div>
      {d.abstract && <div><p className="text-xs font-medium uppercase text-gray-400">Abstract</p><p className="mt-1 whitespace-pre-line text-gray-700">{d.abstract}</p></div>}
      {d.keywords?.length > 0 && <div><p className="text-xs font-medium uppercase text-gray-400">Keywords</p><p className="mt-1 text-gray-700">{d.keywords.join(', ')}</p></div>}
      {Array.isArray(d.coAuthors) && d.coAuthors.length > 0 && (
        <div><p className="text-xs font-medium uppercase text-gray-400">Co-authors</p>
          <ul className="mt-1 text-gray-700">{d.coAuthors.map((a, i) => <li key={i}>{a.name ?? a.email}{a.affiliation ? ` · ${a.affiliation}` : ''}</li>)}</ul></div>
      )}
      {opened.access === 'edit' && opened.work.own && (
        <Link href={`/dashboard/submissions/${opened.work.id}/edit`} className="inline-block font-medium text-brand-600 hover:text-brand-700">Edit the details →</Link>
      )}
    </div>
  )
}

function NoEditor({ opened }: EditorProps) {
  return <Empty>The {opened.editorLabel.toLowerCase()} editor is not built yet{opened.fullEditor ? ` (it comes with ${opened.fullEditor})` : ''}.</Empty>
}

export const EDITOR_COMPONENTS: Record<EditorId, (p: EditorProps) => React.ReactElement> = {
  onlyoffice: OnlyOffice,
  file: ManuscriptFile,
  master: Master,
  images: Images,
  cover: Images,
  proof: Proof,
  template: Templates,
  epub: Epub,
  metadata: Metadata,
  none: NoEditor,
}
