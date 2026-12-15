'use client'

// Structure import (X4): a publisher's own metadata (JATS, BITS, Crossref,
// ONIX or their own XML) becomes the publication's structure: issues,
// articles, books, chapters, entries and the people on them. The preview
// saves nothing; the editor corrects it, then imports.
import React, { useState } from 'react'
import Link from 'next/link'
import { toast } from 'sonner'
import { WORKFLOW_KEYS, workflowFor, type ImportItem, type ImportStructure } from '@pubflow/types'
import { trpc } from '@/lib/trpc-client'
import { useAuth } from '@/hooks/useAuth'
import { Button } from '@/components/ui/Form'
import { STATUS_LABELS } from '@/lib/utils'

type PubType = 'JOURNAL' | 'BOOK' | 'BOOK_SERIES' | 'PROCEEDINGS'
type Source = 'jats' | 'bits' | 'crossref' | 'onix' | 'custom'
const PUB_TYPE_LABELS: Record<PubType, string> = { JOURNAL: 'Journal', BOOK: 'Book', BOOK_SERIES: 'Book series', PROCEEDINGS: 'Proceedings' }
const ACCOUNT_LABELS = { match: 'Existing account', invite: 'Invite by email', none: 'Listed only' } as const
const input = 'rounded-md border border-gray-300 px-2 py-1 text-sm'

// Change one item anywhere in the tree, found by its path of indexes.
function updateAt(items: ImportItem[], path: number[], fn: (it: ImportItem) => ImportItem): ImportItem[] {
  return items.map((it, i) => i !== path[0] ? it
    : path.length === 1 ? fn(it)
    : { ...it, children: updateAt(it.children, path.slice(1), fn) })
}
function removeAt(items: ImportItem[], path: number[]): ImportItem[] {
  if (path.length === 1) return items.filter((_, i) => i !== path[0])
  return items.map((it, i) => i !== path[0] ? it : { ...it, children: removeAt(it.children, path.slice(1)) })
}

function ItemRow({ item, path, depth, onChange, onRemove }: {
  item: ImportItem; path: number[]; depth: number
  onChange: (path: number[], fn: (it: ImportItem) => ImportItem) => void
  onRemove: (path: number[]) => void
}) {
  const [open, setOpen] = useState(depth === 0)
  const def = workflowFor(item.workflowKey)
  return (
    <li className="py-2" style={{ paddingLeft: depth * 20 }}>
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <button type="button" className="w-4 text-gray-400" onClick={() => setOpen(o => !o)} aria-label={open ? 'Hide details' : 'Show details'}>{open ? '▾' : '▸'}</button>
        <input className={`${input} min-w-[16rem] flex-1`} value={item.title} aria-label="Title"
          onChange={e => onChange(path, it => ({ ...it, title: e.target.value }))} />
        <select className={input} value={item.workflowKey} aria-label="Workflow"
          onChange={e => onChange(path, it => ({ ...it, workflowKey: e.target.value as ImportItem['workflowKey'], status: workflowFor(e.target.value as ImportItem['workflowKey']).initial }))}>
          {WORKFLOW_KEYS.map(k => <option key={k} value={k}>{workflowFor(k).name}</option>)}
        </select>
        <select className={input} value={item.status} aria-label="Stage"
          onChange={e => onChange(path, it => ({ ...it, status: e.target.value as ImportItem['status'] }))}>
          {def.stages.map(s => <option key={s.status} value={s.status}>{STATUS_LABELS[s.status] ?? s.status}</option>)}
        </select>
        {item.existingId && <span className="rounded bg-blue-50 px-1.5 py-0.5 text-xs text-blue-700">updates existing</span>}
        <button type="button" className="text-xs text-red-600 hover:underline" onClick={() => onRemove(path)}>Leave out</button>
      </div>
      {open && (
        <div className="mt-2 space-y-1 pl-6 text-xs text-gray-600">
          {(item.doi || item.isbn) && <p>{item.doi && <>DOI {item.doi} </>}{item.isbn && <>ISBN {item.isbn}</>}</p>}
          {item.contributors.length === 0 && <p className="text-amber-700">No people listed: the submission will be held by you.</p>}
          {item.contributors.map((c, ci) => (
            <div key={ci} className="flex flex-wrap items-center gap-2">
              <span className="font-medium text-gray-800">{c.name}</span>
              <span>{c.role}{c.lead ? ' (lead)' : ''}</span>
              {c.email && <span className="text-gray-500">{c.email}</span>}
              <select className={`${input} py-0.5 text-xs`} value={c.account} aria-label={`Account for ${c.name}`}
                onChange={e => onChange(path, it => ({ ...it, contributors: it.contributors.map((x, xi) => xi !== ci ? x : { ...x, account: e.target.value as 'match' | 'invite' | 'none' }) }))}>
                {c.userId && <option value="match">{ACCOUNT_LABELS.match}</option>}
                {c.email && !c.userId && <option value="invite">{ACCOUNT_LABELS.invite}</option>}
                <option value="none">{ACCOUNT_LABELS.none}</option>
              </select>
            </div>
          ))}
        </div>
      )}
      {item.children.length > 0 && (
        <ul className="mt-1 border-l border-gray-100">
          {item.children.map((ch, i) => (
            <ItemRow key={`${ch.ref}-${i}`} item={ch} path={[...path, i]} depth={depth + 1} onChange={onChange} onRemove={onRemove} />
          ))}
        </ul>
      )}
    </li>
  )
}

export default function StructureImportPage() {
  const { user } = useAuth()
  // A publisher manager (X5) imports into their own publishers.
  const allowed = !!user && ['SUPER_ADMIN', 'EDITOR_IN_CHIEF', 'PUBLISHER_MANAGER'].includes(user.role)
  const publishersQ = trpc.roleAssignment.targets.useQuery(undefined, { enabled: allowed })
  const pubsQ = trpc.publication.list.useQuery(undefined, { enabled: allowed })
  const formatsQ = trpc.structureImport.formats.useQuery(undefined, { enabled: allowed })
  const mappingsQ = trpc.structureImport.mappings.useQuery(undefined, { enabled: allowed })
  const utils = trpc.useUtils()
  const previewM = trpc.structureImport.preview.useMutation()
  const commitM = trpc.structureImport.commit.useMutation()
  const saveMappingM = trpc.structureImport.saveMapping.useMutation()

  const [target, setTarget] = useState<'existing' | 'new'>('existing')
  const [publicationId, setPublicationId] = useState('')
  const [newType, setNewType] = useState<PubType>('JOURNAL')
  const [newTitle, setNewTitle] = useState('')
  const [newPublisherId, setNewPublisherId] = useState('')
  const [files, setFiles] = useState<Array<{ name: string; content: string }>>([])
  const [source, setSource] = useState<'' | Source>('')
  const [mappingId, setMappingId] = useState('')
  const [mappingText, setMappingText] = useState('')
  const [mappingName, setMappingName] = useState('')
  const [structure, setStructure] = useState<ImportStructure | null>(null)
  const [problems, setProblems] = useState<string[]>([])
  const [result, setResult] = useState<{ publicationId: string; created: number; updated: number; invited: number; issues: number; warnings: string[] } | null>(null)

  if (user && !allowed) return <p className="p-6 text-sm text-gray-600">Only the editor-in-chief can import a structure.</p>

  const readFiles = async (list: FileList | null) => {
    if (!list) return
    const read = await Promise.all([...list].map(async f => ({ name: f.name, content: await f.text() })))
    setFiles(read); setStructure(null); setResult(null)
  }

  const customMapping = () => {
    if (source !== 'custom' || mappingId) return undefined
    try { return JSON.parse(mappingText) } catch { throw new Error('The field mapping is not valid JSON') }
  }

  const preview = async () => {
    try {
      const r = await previewM.mutateAsync({
        files,
        ...(target === 'existing' ? { publicationId } : { publicationType: newType }),
        ...(source ? { source } : {}),
        ...(source === 'custom' && mappingId ? { mappingId } : {}),
        ...(customMapping() ? { mapping: customMapping() } : {}),
      })
      setStructure(r.structure); setProblems(r.problems); setResult(null)
      if (target === 'new' && !newTitle && r.structure.publication.title) setNewTitle(r.structure.publication.title)
    } catch (err) { toast.error(err instanceof Error ? err.message : 'Could not read the files') }
  }

  const saveMapping = async () => {
    try {
      await saveMappingM.mutateAsync({ name: mappingName, mapping: JSON.parse(mappingText) })
      await utils.structureImport.mappings.invalidate(); toast.success('Mapping saved')
    } catch (err) { toast.error(err instanceof Error ? err.message : 'Could not save the mapping') }
  }

  const commit = async () => {
    if (!structure) return
    try {
      const r = await commitM.mutateAsync({
        structure,
        ...(target === 'existing' ? { publicationId } : {
          newPublication: { title: newTitle, type: newType, ...(newPublisherId ? { publisherId: newPublisherId } : {}), ...(structure.publication.issn ? { issn: structure.publication.issn } : {}), ...(structure.publication.isbn ? { isbn: structure.publication.isbn } : {}) },
        }),
      })
      setResult(r); setStructure(null)
      await utils.publication.list.invalidate()
      toast.success('Imported')
    } catch (err) { toast.error(err instanceof Error ? err.message : 'Could not import') }
  }

  const change = (path: number[], fn: (it: ImportItem) => ImportItem) =>
    setStructure(s => s && { ...s, items: updateAt(s.items, path, fn) })
  const remove = (path: number[]) => setStructure(s => s && { ...s, items: removeAt(s.items, path) })

  const ready = files.length > 0 && (target === 'existing' ? !!publicationId : true) && (source !== 'custom' || !!mappingId || !!mappingText.trim())
  const count = (items: ImportItem[]): number => items.reduce((n, it) => n + 1 + count(it.children), 0)

  return (
    <div className="space-y-5 p-6">
      <div>
        <h1 className="text-lg font-semibold text-gray-900">Import a structure</h1>
        <p className="mt-0.5 max-w-3xl text-sm text-gray-500">
          Create issues, articles, books, chapters and entries from your own metadata instead of typing them in. Nothing is saved until you import. Importing the same files again updates the details but leaves each item at its stage.
        </p>
      </div>

      <section className="space-y-3 rounded-xl border border-gray-200 bg-white p-5">
        <h2 className="text-sm font-semibold text-gray-900">1. Where it goes</h2>
        <div className="flex flex-wrap gap-4 text-sm">
          <label className="flex items-center gap-1.5"><input type="radio" checked={target === 'existing'} onChange={() => setTarget('existing')} /> An existing publication</label>
          <label className="flex items-center gap-1.5"><input type="radio" checked={target === 'new'} onChange={() => setTarget('new')} /> A new publication</label>
        </div>
        {target === 'existing' ? (
          <select className={input} value={publicationId} onChange={e => setPublicationId(e.target.value)} aria-label="Publication">
            <option value="">Choose a publication</option>
            {(pubsQ.data ?? []).map((p: { id: string; title: string }) => <option key={p.id} value={p.id}>{p.title}</option>)}
          </select>
        ) : (
          <div className="flex flex-wrap gap-2">
            <select className={input} value={newType} onChange={e => setNewType(e.target.value as PubType)} aria-label="Kind of publication">
              {(Object.keys(PUB_TYPE_LABELS) as PubType[]).map(t => <option key={t} value={t}>{PUB_TYPE_LABELS[t]}</option>)}
            </select>
            <input className={`${input} min-w-[20rem]`} placeholder="Title (taken from the files if left empty)" value={newTitle} onChange={e => setNewTitle(e.target.value)} />
            <select className={input} value={newPublisherId} onChange={e => setNewPublisherId(e.target.value)} aria-label="Publisher">
              <option value="">{user?.role === 'PUBLISHER_MANAGER' ? 'Choose your publisher…' : 'No publisher'}</option>
              {(publishersQ.data?.publishers ?? []).map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </div>
        )}
      </section>

      <section className="space-y-3 rounded-xl border border-gray-200 bg-white p-5">
        <h2 className="text-sm font-semibold text-gray-900">2. The files</h2>
        <input type="file" multiple accept=".xml,text/xml,application/xml" onChange={e => readFiles(e.target.files)} className="text-sm" />
        {files.length > 0 && <p className="text-xs text-gray-500">{files.length} file{files.length === 1 ? '' : 's'}: {files.map(f => f.name).join(', ')}</p>}
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span>Format</span>
          <select className={input} value={source} onChange={e => setSource(e.target.value as '' | Source)} aria-label="Format">
            <option value="">Recognise it from the files</option>
            {(formatsQ.data?.sources ?? []).map(s => <option key={s.key} value={s.key}>{s.label}</option>)}
          </select>
        </div>
        {source === 'custom' && (
          <div className="space-y-2">
            <select className={input} value={mappingId} onChange={e => setMappingId(e.target.value)} aria-label="Saved mapping">
              <option value="">Write a field mapping below</option>
              {(mappingsQ.data ?? []).map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
            </select>
            {!mappingId && (
              <>
                <p className="text-xs text-gray-500">Say where each field is in your XML. Paths are element names separated by &quot;/&quot;; &quot;@name&quot; reads an attribute.</p>
                <textarea className={`${input} h-56 w-full font-mono text-xs`} value={mappingText} onChange={e => setMappingText(e.target.value)} aria-label="Field mapping" />
                <div className="flex flex-wrap gap-2">
                  {!mappingText && formatsQ.data && <Button size="sm" variant="secondary" onClick={() => setMappingText(JSON.stringify(formatsQ.data.exampleMapping, null, 2))}>Start from the example</Button>}
                  <input className={input} placeholder="Name, to use it again" value={mappingName} onChange={e => setMappingName(e.target.value)} />
                  <Button size="sm" variant="secondary" disabled={!mappingName.trim() || !mappingText.trim()} loading={saveMappingM.isPending} onClick={saveMapping}>Save mapping</Button>
                </div>
              </>
            )}
          </div>
        )}
        <Button disabled={!ready} loading={previewM.isPending} onClick={preview}>Preview</Button>
      </section>

      {structure && (
        <section className="space-y-3 rounded-xl border border-gray-200 bg-white p-5">
          <h2 className="text-sm font-semibold text-gray-900">3. Check and correct</h2>
          <p className="text-xs text-gray-500">
            {count(structure.items)} item{count(structure.items) === 1 ? '' : 's'}{structure.issues.length > 0 && <>, {structure.issues.length} issue{structure.issues.length === 1 ? '' : 's'}</>}.
            People with an account are linked to it; people with only an email can be invited, and they get an email to set a password.
          </p>
          {problems.length > 0 && (
            <ul className="list-disc space-y-0.5 rounded-lg border border-amber-300 bg-amber-50 p-3 pl-7 text-xs text-amber-900">
              {problems.map((p, i) => <li key={i}>{p}</li>)}
            </ul>
          )}
          {structure.warnings.length > 0 && (
            <ul className="list-disc space-y-0.5 rounded-lg border border-gray-200 bg-gray-50 p-3 pl-7 text-xs text-gray-700">
              {structure.warnings.map((w, i) => <li key={i}>{w}</li>)}
            </ul>
          )}
          {structure.issues.length > 0 && (
            <p className="text-xs text-gray-600">Issues: {structure.issues.map(i => [i.volume && `Vol. ${i.volume}`, i.number && `No. ${i.number}`, i.year].filter(Boolean).join(' ')).join('; ')}</p>
          )}
          <ul className="divide-y divide-gray-100">
            {structure.items.map((it, i) => <ItemRow key={`${it.ref}-${i}`} item={it} path={[i]} depth={0} onChange={change} onRemove={remove} />)}
          </ul>
          <div className="flex flex-wrap items-center gap-3">
            <Button disabled={structure.items.length === 0 || (target === 'new' && newTitle.trim().length < 2)} loading={commitM.isPending} onClick={commit}>Import</Button>
            <Button variant="secondary" onClick={preview} loading={previewM.isPending}>Check again</Button>
            {target === 'new' && newTitle.trim().length < 2 && <span className="text-xs text-amber-700">Give the new publication a title first.</span>}
          </div>
        </section>
      )}

      {result && (
        <section className="space-y-2 rounded-xl border border-green-200 bg-green-50 p-5 text-sm text-green-900">
          <h2 className="font-semibold">Imported</h2>
          <p>{result.created} created, {result.updated} updated, {result.issues} issue{result.issues === 1 ? '' : 's'}, {result.invited} invited.</p>
          {result.warnings.length > 0 && <ul className="list-disc pl-5 text-xs">{result.warnings.map((w, i) => <li key={i}>{w}</li>)}</ul>}
          <Link href="/dashboard/editorial" className="text-green-800 underline">Go to the editorial board</Link>
        </section>
      )}
    </div>
  )
}
