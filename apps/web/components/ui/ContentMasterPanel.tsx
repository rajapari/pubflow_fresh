'use client'

// Content master (X1): the article as JATS or the book as BITS, with its
// versions. PDF, EPUB and HTML are made from the latest version; to change
// the text, download the Word copy (or the XML), edit it and send it back.
import React, { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { FileCode2, Download, Upload, RefreshCw, Play } from 'lucide-react'
import { trpc } from '@/lib/trpc-client'
import { formatDate } from '@/lib/utils'

const STATUS_STYLE: Record<string, string> = {
  QUEUED: 'bg-gray-100 text-gray-600', PROCESSING: 'bg-blue-50 text-blue-700',
  COMPLETED: 'bg-green-50 text-green-700', FAILED: 'bg-red-50 text-red-700', RETRYING: 'bg-amber-50 text-amber-700',
}
const VALIDATION_STYLE: Record<string, string> = { pass: 'text-green-700', warn: 'text-amber-700', fail: 'text-red-700', error: 'text-gray-500' }
const SOURCE_LABEL: Record<string, string> = { manuscript: 'from the manuscript', edit: 'from an edited file', assembled: 'assembled from its parts', artwork: 'with the approved artwork put in' }
const FORMAT_LABEL: Record<string, string> = { PDF_WEB: 'PDF', PDF_PRINT: 'Print PDF', EPUB: 'EPUB', HTML: 'HTML', JATS_XML: 'XML' }

export function ContentMasterPanel({ submissionId }: { submissionId: string }) {
  const utils = trpc.useUtils()
  const [busy, setBusy] = useState(false)
  const listQ = trpc.content.list.useQuery({ submissionId }, { refetchInterval: busy ? 3000 : false })
  const buildM = trpc.content.build.useMutation()
  const generateM = trpc.content.generate.useMutation()
  const uploadUrlM = trpc.content.editUploadUrl.useMutation()
  const submitEditM = trpc.content.submitEdit.useMutation()
  const restoreM = trpc.content.restore.useMutation()
  const [showHistory, setShowHistory] = useState(false)
  const [note, setNote] = useState('')
  const [uploading, setUploading] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)

  const data = listQ.data
  const running = !!data && (data.masters.some(m => m.status === 'QUEUED' || m.status === 'PROCESSING') || data.outputs.some(o => o.status === 'QUEUED' || o.status === 'PROCESSING'))
  // Builds finish in the background: poll while one is under way.
  useEffect(() => { setBusy(running) }, [running])

  if (listQ.isLoading) return <p className="text-xs text-gray-400">Loading the content master…</p>
  if (listQ.error) return <p className="text-xs text-red-600">{listQ.error.message}</p>
  if (!data || !data.kind) return <p className="text-xs text-gray-500">A multi-volume set has no text of its own: each volume has its master.</p>

  const latest = data.masters.find(m => m.isLatest)
  const attempt = data.masters[0]
  const assembled = data.kind === 'assembled'
  const refresh = () => Promise.all([utils.content.list.invalidate({ submissionId }), utils.typesetting.listOutputs.invalidate({ submissionId })])
  const act = async (fn: () => Promise<unknown>, ok: string) => {
    try { await fn(); await refresh(); setBusy(true); toast.success(ok) } catch (err) { toast.error(err instanceof Error ? err.message : 'Could not do that') }
  }
  const download = async (masterId: string, as: 'xml' | 'docx') => {
    try {
      const { url } = await utils.content.downloadUrl.fetch({ masterId, as })
      window.open(url, '_blank', 'noopener')
    } catch (err) { toast.error(err instanceof Error ? err.message : 'Could not download') }
  }
  const sendEdit = async (file: File) => {
    setUploading(true)
    try {
      const { uploadUrl, minioKey } = await uploadUrlM.mutateAsync({ submissionId, filename: file.name })
      const res = await fetch(uploadUrl, { method: 'PUT', body: file, headers: { 'Content-Type': file.type || 'application/octet-stream' } })
      if (!res.ok) throw new Error('Upload failed')
      await submitEditM.mutateAsync({ submissionId, minioKey, note: note.trim() || undefined })
      setNote(''); await refresh(); setBusy(true)
      toast.success('The edit is becoming the next version')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not send the edit')
    } finally {
      setUploading(false)
      if (fileRef.current) fileRef.current.value = ''
    }
  }

  return (
    <div className="mb-3 rounded-lg border border-gray-200 bg-white p-3">
      <div className="flex flex-wrap items-center gap-2">
        <FileCode2 size={15} className="text-gray-500" />
        <span className="text-sm font-medium text-gray-800">Content master</span>
        <span className="text-xs text-gray-500">{data.kindLabel}</span>
        {latest && <span className="text-xs text-gray-500">· v{latest.version} {SOURCE_LABEL[latest.source] ?? ''}{latest.completedAt ? `, ${formatDate(latest.completedAt)}` : ''}</span>}
        {latest?.validation && <span className={`text-xs ${VALIDATION_STYLE[latest.validation.status] ?? ''}`}>· check: {latest.validation.status}</span>}
      </div>

      {attempt && attempt.status !== 'COMPLETED' && (
        <p className={`mt-2 inline-block rounded px-2 py-0.5 text-xs ${STATUS_STYLE[attempt.status] ?? ''}`}>
          {attempt.status === 'FAILED' ? `The last ${attempt.source === 'edit' ? 'edit' : 'build'} failed: ${attempt.errorMessage ?? 'unknown error'}` : attempt.status === 'QUEUED' ? 'Waiting to build…' : 'Building…'}
        </p>
      )}
      {!latest && !attempt && (
        <p className="mt-2 text-xs text-gray-500">
          No master yet. {data.open ? `It is ${assembled ? 'assembled from the parts' : 'built from the latest manuscript'} on arrival at ${assembled ? 'assembly' : 'typesetting'}, or now with the button below.` : 'It is built once copyediting is done.'}
        </p>
      )}
      {latest && latest.notes.length > 0 && (
        <ul className="mt-2 list-disc space-y-0.5 pl-5 text-xs text-gray-600">{latest.notes.slice(0, 8).map((n, i) => <li key={i}>{n}</li>)}</ul>
      )}
      {latest?.validation?.checks && latest.validation.status !== 'pass' && (
        <ul className="mt-1 list-disc space-y-0.5 pl-5 text-xs text-amber-800">
          {latest.validation.checks.filter(c => c.level !== 'info').slice(0, 6).map((c, i) => <li key={i}>{c.message}</li>)}
        </ul>
      )}

      <div className="mt-3 flex flex-wrap items-center gap-2">
        {latest && <button type="button" onClick={() => download(latest.id, 'xml')} className="flex items-center gap-1 rounded bg-gray-100 px-2.5 py-1 text-xs text-gray-700 hover:bg-gray-200"><Download size={12} /> XML</button>}
        {latest?.hasEditCopy && <button type="button" onClick={() => download(latest.id, 'docx')} className="flex items-center gap-1 rounded bg-gray-100 px-2.5 py-1 text-xs text-gray-700 hover:bg-gray-200"><Download size={12} /> Word copy to edit</button>}
        {data.open && (
          <button type="button" disabled={running || buildM.isPending}
            onClick={() => act(() => buildM.mutateAsync({ submissionId }), assembled ? 'Assembling the book' : 'Building the master')}
            className="flex items-center gap-1 rounded bg-gray-100 px-2.5 py-1 text-xs text-gray-700 hover:bg-gray-200 disabled:opacity-50">
            <RefreshCw size={12} /> {assembled ? (latest ? 'Assemble again' : 'Assemble') : latest ? 'Rebuild from the manuscript' : 'Build now'}
          </button>
        )}
        {data.open && latest && (
          <button type="button" disabled={running || generateM.isPending}
            onClick={() => act(() => generateM.mutateAsync({ submissionId, formats: ['PDF_WEB', 'EPUB', 'HTML'] }), 'Making PDF, EPUB and HTML')}
            className="flex items-center gap-1 rounded bg-brand-50 px-2.5 py-1 text-xs font-medium text-brand-700 hover:bg-brand-100 disabled:opacity-50">
            <Play size={12} /> Make PDF, EPUB and HTML
          </button>
        )}
      </div>
      {latest && data.open && !assembled && (
        <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-gray-100 pt-3">
          <span className="text-xs text-gray-600">Send back an edit (Word, ODT or the XML):</span>
          <input className="rounded border border-gray-300 px-2 py-0.5 text-xs" placeholder="What changed (optional)" value={note} onChange={e => setNote(e.target.value)} maxLength={1000} />
          <input ref={fileRef} type="file" accept=".docx,.odt,.xml" className="hidden" onChange={e => { const f = e.target.files?.[0]; if (f) void sendEdit(f) }} />
          <button type="button" disabled={uploading || running} onClick={() => fileRef.current?.click()}
            className="flex items-center gap-1 rounded bg-gray-100 px-2.5 py-1 text-xs text-gray-700 hover:bg-gray-200 disabled:opacity-50">
            <Upload size={12} /> {uploading ? 'Sending…' : 'Choose file'}
          </button>
          <span className="w-full text-[11px] text-gray-500">The title, people, abstract and licence come from the submission record; change them there. A rebuild from the manuscript discards edits made here.</span>
        </div>
      )}
      {assembled && latest && <p className="mt-2 text-[11px] text-gray-500">To change the text, edit the chapter or entry itself, then assemble again.</p>}

      {data.masters.length > 1 && (
        <div className="mt-2">
          <button type="button" className="text-xs text-gray-500 underline" onClick={() => setShowHistory(s => !s)}>{showHistory ? 'Hide' : 'Show'} earlier versions</button>
          {showHistory && (
            <ul className="mt-1 space-y-1 text-xs text-gray-600">
              {data.masters.filter(m => !m.isLatest).map(m => (
                <li key={m.id} className="flex flex-wrap items-center gap-2">
                  <span className={`rounded px-1.5 py-0.5 ${STATUS_STYLE[m.status] ?? ''}`}>{m.version ? `v${m.version}` : m.status.toLowerCase()}</span>
                  <span>{SOURCE_LABEL[m.source] ?? m.source}{m.createdBy ? ` by ${m.createdBy}` : ''}, {formatDate(m.createdAt)}</span>
                  {m.note && <span className="italic">“{m.note}”</span>}
                  {m.status === 'COMPLETED' && <button type="button" className="underline" onClick={() => download(m.id, 'xml')}>XML</button>}
                  {/* W2: back as the newest version, its outputs made again. */}
                  {m.status === 'COMPLETED' && !assembled && (
                    <button type="button" className="underline" disabled={restoreM.isPending}
                      onClick={() => act(() => restoreM.mutateAsync({ masterId: m.id }), `Restoring version ${m.version}: its PDF, EPUB and HTML are being made again`)}>
                      Restore
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {data.outputs.length > 0 && (
        <p className="mt-2 text-[11px] text-gray-500">
          Made from the master: {data.outputs.slice(0, 6).map(o => `${FORMAT_LABEL[o.format] ?? o.format} (v${o.masterVersion ?? '?'}, ${o.status.toLowerCase()})`).join(', ')}
        </p>
      )}
    </div>
  )
}
