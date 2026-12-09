'use client'

// Layout templates for one journal: upload the publisher's InDesign (IDML)
// or LaTeX template, the porting bot turns it into a Scribus or LaTeX
// template, and the default one per engine is what typesetting uses when
// nobody picks a template explicitly (journal default, else organisation).
import React, { useRef, useState } from 'react'
import { toast } from 'sonner'
import { trpc } from '@/lib/trpc-client'
import { Button } from '@/components/ui/Form'
import { useConfirm } from '@/components/ui/ConfirmDialog'
import { formatDate } from '@/lib/utils'

type Template = {
  id: string; name: string; sourceFormat: string; targetEngine: string
  status: 'DRAFT' | 'PROCESSING' | 'READY' | 'FAILED'; errorMessage: string | null
  isDefault: boolean; publicationId: string | null; updatedAt: string | Date
}

const ENGINES = [
  { value: 'LATEX',   label: 'LaTeX' },
  { value: 'SCRIBUS', label: 'Scribus' },
] as const
const engineName = (e: string) => ENGINES.find(x => x.value === e)?.label ?? e

const STATUS: Record<Template['status'], [string, string]> = {
  DRAFT:      ['Queued',     'bg-blue-100 text-blue-700'],
  PROCESSING: ['Converting…', 'bg-blue-100 text-blue-700'],
  READY:      ['Ready',      'bg-green-100 text-green-700'],
  FAILED:     ['Failed',     'bg-red-100 text-red-700'],
}

// .indd and PDF can't be converted (the bot would only fail with this
// advice), so say it up front instead of accepting the upload.
function sourceFormatOf(filename: string): 'IDML' | 'LATEX' | { error: string } {
  const ext = filename.toLowerCase().split('.').pop() ?? ''
  if (ext === 'idml') return 'IDML'
  if (ext === 'cls') return 'LATEX'
  if (ext === 'tex') return { error: 'Typesetting needs the LaTeX class file (.cls), not a .tex document. Ask the publisher for their .cls file.' }
  if (ext === 'indd') return { error: 'InDesign .indd files can’t be read. In InDesign use File › Export › InDesign Markup (IDML) and upload the .idml file.' }
  if (ext === 'pdf') return { error: 'A PDF has no editable layout. Ask the publisher for the InDesign (IDML) or LaTeX class (.cls) template.' }
  return { error: 'Upload an InDesign .idml file or a LaTeX .cls class file.' }
}

// Bot errors are stored as String(err) ("Error: ...").
const cleanError = (m: string | null) => (m ?? '').replace(/^Error:\s*/, '')

export function LayoutTemplatesPanel({ publicationId, canEdit }: { publicationId: string; canEdit: boolean }) {
  const utils = trpc.useUtils()
  // Poll while the porting bot is working on something.
  const [converting, setConverting] = useState(false)
  const listQ = trpc.layoutTemplate.list.useQuery({ publicationId }, { refetchInterval: converting ? 3000 : false })
  React.useEffect(() => {
    setConverting(((listQ.data ?? []) as Template[]).some(t => t.status === 'DRAFT' || t.status === 'PROCESSING'))
  }, [listQ.data])
  const getUploadUrl = trpc.layoutTemplate.getUploadUrl.useMutation()
  const createM      = trpc.layoutTemplate.create.useMutation()
  const updateM      = trpc.layoutTemplate.update.useMutation()
  const reprocessM   = trpc.layoutTemplate.reprocess.useMutation()
  const deleteM      = trpc.layoutTemplate.delete.useMutation()
  const { confirm, ConfirmDialog } = useConfirm()
  const fileRef = useRef<HTMLInputElement>(null)

  const [adding, setAdding] = useState(false)
  const [name, setName] = useState('')
  const [file, setFile] = useState<File | null>(null)
  const [engine, setEngine] = useState<'LATEX' | 'SCRIBUS'>('LATEX')
  const [allJournals, setAllJournals] = useState(false)
  const [makeDefault, setMakeDefault] = useState(true)
  const [uploading, setUploading] = useState(false)

  const templates = (listQ.data ?? []) as Template[]
  const inUse = (e: string) =>
    templates.find(t => t.targetEngine === e && t.status === 'READY' && t.isDefault && t.publicationId === publicationId)
    ?? templates.find(t => t.targetEngine === e && t.status === 'READY' && t.isDefault && t.publicationId === null)

  const fmt = file ? sourceFormatOf(file.name) : null

  const reset = () => {
    setAdding(false); setName(''); setFile(null); setEngine('LATEX'); setAllJournals(false); setMakeDefault(true)
    if (fileRef.current) fileRef.current.value = ''
  }

  const upload = async () => {
    if (!file || !fmt) { toast.error('Choose a template file.'); return }
    if (typeof fmt !== 'string') { toast.error(fmt.error); return }
    if (name.trim().length < 2) { toast.error('Give the template a name (at least 2 characters).'); return }
    if (file.size === 0) { toast.error('The file is empty.'); return }
    if (file.size > 50 * 1024 * 1024) { toast.error('Template files must be 50 MB or smaller.'); return }
    setUploading(true)
    try {
      const mimeType = fmt === 'IDML' ? 'application/vnd.adobe.indesign-idml-package' : 'application/x-tex'
      const { url, minioKey } = await getUploadUrl.mutateAsync({ filename: file.name, mimeType })
      const res = await fetch(url, { method: 'PUT', body: file, headers: { 'Content-Type': mimeType } })
      if (!res.ok) throw new Error('Upload failed')
      await createM.mutateAsync({
        name: name.trim(), sourceMinioKey: minioKey, sourceFormat: fmt,
        targetEngine: fmt === 'LATEX' ? 'LATEX' : engine,
        publicationId: allJournals ? undefined : publicationId,
        isDefault: makeDefault,
      })
      toast.success('Template uploaded — converting now')
      reset()
      listQ.refetch()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Upload failed')
    } finally {
      setUploading(false)
    }
  }

  const act = async (fn: () => Promise<unknown>, ok: string) => {
    try { await fn(); toast.success(ok); listQ.refetch() }
    catch (err) { toast.error(err instanceof Error ? err.message : 'Something went wrong') }
  }

  const download = async (t: Template) => {
    try {
      const { url } = await utils.layoutTemplate.getDownloadUrl.fetch({ id: t.id }, { staleTime: 0 })
      window.open(url, '_blank')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not download the template')
    }
  }

  const remove = async (t: Template) => {
    if (!(await confirm({
      title: 'Delete layout template?',
      message: t.publicationId
        ? `"${t.name}" will be deleted.`
        : `"${t.name}" is shared by all journals. Deleting it affects every journal that relies on it.`,
      confirmLabel: 'Delete',
      danger: true,
    }))) return
    act(() => deleteM.mutateAsync({ id: t.id }), 'Template deleted')
  }

  return (
    <div className="p-5 space-y-4">
      {ConfirmDialog}
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 className="text-sm font-semibold text-gray-900">Layout templates</h2>
          <p className="mt-0.5 text-xs text-gray-500">
            Upload the publisher&apos;s InDesign (IDML) or LaTeX class (.cls) template. It&apos;s converted into a Scribus or LaTeX
            template, and the default one is used whenever this journal&apos;s articles are typeset with that engine.
            IDML conversion keeps page size, margins, columns, fonts and paragraph styles — have a designer check
            the result.
          </p>
        </div>
        {canEdit && !adding && <Button variant="secondary" onClick={() => setAdding(true)}>Upload template</Button>}
      </div>

      <ul className="grid gap-2 sm:grid-cols-2 text-sm">
        {ENGINES.map(e => {
          const t = inUse(e.value)
          return (
            <li key={e.value} className="rounded-lg bg-gray-50 px-3 py-2 text-gray-700">
              {e.label}:{' '}
              {t ? <><strong>{t.name}</strong>{t.publicationId ? '' : ' (all journals)'}</>
                : e.value === 'LATEX' ? <span className="text-gray-500">built-in article layout</span>
                : <span className="text-amber-700">none — Scribus typesetting needs a template</span>}
            </li>
          )
        })}
      </ul>

      {listQ.isLoading ? (
        <p className="text-sm text-gray-400">Loading…</p>
      ) : templates.length > 0 && (
        <ul className="divide-y divide-gray-100 rounded-lg border border-gray-200">
          {templates.map(t => {
            const [label, cls] = STATUS[t.status]
            const used = inUse(t.targetEngine)?.id === t.id
            return (
              <li key={t.id} className="px-3 py-2.5 text-sm">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="font-medium text-gray-900">
                      {t.name}
                      <span className={`ml-2 rounded-full px-2 py-0.5 text-xs font-medium ${cls}`}>{label}</span>
                      {used && <span className="ml-1.5 rounded-full bg-green-100 px-2 py-0.5 text-xs font-medium text-green-700">In use</span>}
                      {t.isDefault && !used && (
                        <span className="ml-1.5 rounded-full bg-gray-100 px-2 py-0.5 text-xs text-gray-600">
                          {t.status === 'READY' ? 'Default for all journals' : 'Default once ready'}
                        </span>
                      )}
                    </p>
                    <p className="text-xs text-gray-500">
                      {t.sourceFormat === 'IDML' ? 'InDesign' : 'LaTeX'} → {engineName(t.targetEngine)} ·{' '}
                      {t.publicationId ? 'this journal' : 'all journals'} · updated {formatDate(t.updatedAt as string)}
                    </p>
                  </div>
                  <div className="flex shrink-0 gap-3 text-xs">
                    {t.status === 'READY' && <button onClick={() => download(t)} className="text-gray-600 hover:underline">Download</button>}
                    {canEdit && t.status === 'READY' && !t.isDefault && (
                      <button onClick={() => act(() => updateM.mutateAsync({ id: t.id, isDefault: true }), `"${t.name}" is now the default`)}
                        className="text-brand-600 hover:underline">Make default</button>
                    )}
                    {canEdit && (t.status === 'FAILED' || t.status === 'READY') && (
                      <button onClick={() => act(() => reprocessM.mutateAsync({ id: t.id }), 'Converting again')}
                        className="text-gray-600 hover:underline">Re-convert</button>
                    )}
                    {canEdit && <button onClick={() => remove(t)} className="text-red-600 hover:underline">Delete</button>}
                  </div>
                </div>
                {t.status === 'FAILED' && t.errorMessage && (
                  <p className="mt-1.5 rounded bg-red-50 px-2 py-1 text-xs text-red-700">{cleanError(t.errorMessage)}</p>
                )}
              </li>
            )
          })}
        </ul>
      )}

      {adding && (
        <div className="space-y-3 rounded-lg border border-brand-200 bg-brand-50/40 p-4">
          <h3 className="text-sm font-semibold text-gray-900">Upload a layout template</h3>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="block text-xs font-medium text-gray-700">
              Name
              <input
                value={name} maxLength={150} onChange={e => setName(e.target.value)}
                placeholder="e.g. Journal article layout 2027"
                className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm font-normal focus:outline-none focus:ring-2 focus:ring-brand-500"
              />
            </label>
            <label className="block text-xs font-medium text-gray-700">
              Template file (.idml or .cls)
              <input
                ref={fileRef} type="file" accept=".idml,.cls"
                onChange={e => setFile(e.target.files?.[0] ?? null)}
                className="mt-1 block w-full text-sm font-normal text-gray-700 file:mr-3 file:rounded file:border-0 file:bg-gray-100 file:px-3 file:py-1.5 file:text-sm"
              />
            </label>
            {fmt === 'IDML' && (
              <label className="block text-xs font-medium text-gray-700">
                Convert to
                <select
                  value={engine} onChange={e => setEngine(e.target.value as 'LATEX' | 'SCRIBUS')}
                  className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm font-normal focus:outline-none focus:ring-2 focus:ring-brand-500"
                >
                  <option value="LATEX">LaTeX (automatic typesetting)</option>
                  <option value="SCRIBUS">Scribus (designer finishes the layout)</option>
                </select>
              </label>
            )}
            <fieldset className="text-xs font-medium text-gray-700">
              Applies to
              <div className="mt-2 flex gap-4 font-normal text-sm">
                <label className="flex items-center gap-1.5">
                  <input type="radio" checked={!allJournals} onChange={() => setAllJournals(false)} /> This journal
                </label>
                <label className="flex items-center gap-1.5">
                  <input type="radio" checked={allJournals} onChange={() => setAllJournals(true)} /> All journals
                </label>
              </div>
            </fieldset>
          </div>
          {fmt && typeof fmt !== 'string' && <p className="text-xs text-red-700">{fmt.error}</p>}
          <label className="flex items-center gap-2 text-sm text-gray-700">
            <input
              type="checkbox" checked={makeDefault} onChange={e => setMakeDefault(e.target.checked)}
              className="h-4 w-4 rounded border-gray-300 text-brand-600 focus:ring-brand-500"
            />
            Use as the default {fmt === 'LATEX' || engine === 'LATEX' ? 'LaTeX' : 'Scribus'} template once it&apos;s converted
          </label>
          <div className="flex gap-2">
            <Button onClick={upload} loading={uploading} disabled={!file || typeof fmt !== 'string'}>Upload</Button>
            <Button variant="secondary" onClick={reset} disabled={uploading}>Cancel</Button>
          </div>
        </div>
      )}
    </div>
  )
}
