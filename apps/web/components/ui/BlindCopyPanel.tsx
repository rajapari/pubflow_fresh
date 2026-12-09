'use client'

// Editors' view of the reviewers' anonymized manuscript copy (double-blind
// journals): what the Anonymizer removed, what an editor should still
// check, and the controls to download, re-run or replace it. Reviewers
// can't download the manuscript at all until this copy exists.
import React, { useRef, useState } from 'react'
import { toast } from 'sonner'
import { trpc } from '@/lib/trpc-client'
import { Button } from '@/components/ui/Form'
import { useConfirm } from '@/components/ui/ConfirmDialog'
import { ACCEPT_EXTENSIONS, detectMime } from '@/components/ui/FileUpload'
import { formatDate } from '@/lib/utils'

type Report = {
  status?: 'pending' | 'done' | 'unsupported' | 'error'
  source?: 'bot' | 'editor'
  ranAt?: string
  reason?: string
  replaced?: Record<string, number>
  residual?: Array<{ term: string; count: number; examples: string[] }>
  metadataCleared?: string[]
  notes?: string[]
}

const REPLACED_WORDS: Record<string, [string, string]> = {
  name: ['name', 'names'], email: ['email address', 'email addresses'],
  orcid: ['ORCID iD', 'ORCID iDs'], affiliation: ['affiliation', 'affiliations'],
}

export function BlindCopyPanel({ manuscript, onChange }: {
  manuscript: { id: string; version: number; anonymizedKey?: string | null; anonymization?: unknown }
  onChange: () => void
}) {
  const utils = trpc.useUtils()
  const regenerate = trpc.submission.regenerateBlindCopy.useMutation()
  const getUploadUrl = trpc.submission.getBlindCopyUploadUrl.useMutation()
  const confirmUpload = trpc.submission.confirmBlindCopy.useMutation()
  const { confirm, ConfirmDialog } = useConfirm()
  const fileRef = useRef<HTMLInputElement>(null)
  const [uploading, setUploading] = useState(false)

  const r = (manuscript.anonymization ?? null) as Report | null
  const status = r?.status

  const download = async () => {
    try {
      const { url } = await utils.submission.getBlindCopyUrl.fetch({ manuscriptId: manuscript.id }, { staleTime: 0 })
      window.open(url, '_blank')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not get the anonymized copy')
    }
  }

  const rerun = async () => {
    if (r?.source === 'editor' && !(await confirm({
      title: 'Replace your uploaded copy?',
      message: 'The anonymized copy an editor uploaded will be replaced with a new automatic one.',
      confirmLabel: 'Re-run anonymizer',
    }))) return
    try {
      await regenerate.mutateAsync({ manuscriptId: manuscript.id })
      toast.success('Anonymizer started')
      onChange()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not start the anonymizer')
    }
  }

  const upload = async (file: File) => {
    if (file.size === 0) { toast.error('The file is empty.'); return }
    setUploading(true)
    try {
      const mimeType = detectMime(file)
      const { uploadId, uploadUrl } = await getUploadUrl.mutateAsync({
        manuscriptId: manuscript.id, filename: file.name, mimeType, size: file.size,
      })
      const res = await fetch(uploadUrl, { method: 'PUT', body: file, headers: { 'Content-Type': mimeType } })
      if (!res.ok) throw new Error('Upload failed')
      await confirmUpload.mutateAsync({ manuscriptId: manuscript.id, uploadId })
      toast.success('Anonymized copy replaced — reviewers will get this file')
      onChange()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Upload failed')
    } finally {
      setUploading(false)
      if (fileRef.current) fileRef.current.value = ''
    }
  }

  const removed = Object.entries(r?.replaced ?? {})
    .filter(([, n]) => n > 0)
    .map(([k, n]) => `${n} ${(REPLACED_WORDS[k] ?? [k, k])[n === 1 ? 0 : 1]}`)

  return (
    <div className="bg-white rounded-lg p-6 shadow">
      {ConfirmDialog}
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 className="text-lg font-semibold text-gray-900">Blind-review copy</h2>
          <p className="text-xs text-gray-500 mt-0.5">
            Version {manuscript.version} · double-blind journal — reviewers only ever get this file.
          </p>
        </div>
        <span className={`shrink-0 rounded-full px-2.5 py-0.5 text-xs font-medium ${
          status === 'done' ? 'bg-green-100 text-green-700'
          : status === 'pending' ? 'bg-blue-100 text-blue-700'
          : status ? 'bg-red-100 text-red-700' : 'bg-gray-100 text-gray-600'}`}>
          {status === 'done' ? 'Ready' : status === 'pending' ? 'Being prepared…'
            : status === 'unsupported' || status === 'error' ? 'Needs an editor' : 'Not made yet'}
        </span>
      </div>

      <div className="mt-4 space-y-3 text-sm">
        {status === 'done' && (
          <p className="text-gray-700">
            {r?.source === 'editor'
              ? `Uploaded by an editor${r.ranAt ? ` on ${formatDate(r.ranAt)}` : ''}.`
              : <>Made automatically{r?.ranAt ? ` on ${formatDate(r.ranAt)}` : ''}. Removed {removed.length ? removed.join(', ') : 'no names from the text'}
                {r?.metadataCleared?.length ? <>; also cleared {r.metadataCleared.join(', ')}</> : null}.</>}
          </p>
        )}

        {(status === 'unsupported' || status === 'error') && (
          <p className="rounded-lg bg-red-50 px-3 py-2 text-red-700">
            It couldn&apos;t be made automatically{r?.reason ? ` (${r.reason})` : ''}. Reviewers can&apos;t download
            the manuscript until you upload an anonymized copy{status === 'error' ? ' or re-run the anonymizer' : ''}.
          </p>
        )}

        {status === 'done' && r?.source !== 'editor' && !!r?.residual?.length && (
          <div className="rounded-lg bg-amber-50 px-3 py-2 text-amber-800">
            <p className="font-medium">Check before inviting reviewers</p>
            <p className="text-xs mt-0.5">
              An author&apos;s surname still appears on its own — often a self-citation. It was left in case it&apos;s
              someone else; if it identifies the author, download the copy, fix it, and upload it below.
            </p>
            <ul className="mt-2 space-y-1.5 text-xs">
              {r.residual.map(res => (
                <li key={res.term}>
                  <span className="font-semibold">{res.term}</span> ×{res.count}
                  {res.examples.map((ex, i) => <span key={i} className="block text-amber-700">“…{ex}…”</span>)}
                </li>
              ))}
            </ul>
          </div>
        )}

        {!!r?.notes?.length && (
          <ul className="list-disc pl-5 text-xs text-gray-600">{r.notes.map((n, i) => <li key={i}>{n}</li>)}</ul>
        )}
      </div>

      <div className="mt-4 flex flex-wrap gap-2">
        {manuscript.anonymizedKey && <Button variant="secondary" onClick={download}>Download anonymized copy</Button>}
        <Button variant="outline" onClick={rerun} loading={regenerate.isPending} disabled={status === 'pending'}>
          {status ? 'Re-run anonymizer' : 'Make it now'}
        </Button>
        <Button variant="outline" onClick={() => fileRef.current?.click()} loading={uploading}>
          Upload my own anonymized copy
        </Button>
        <input ref={fileRef} type="file" accept={ACCEPT_EXTENSIONS} className="hidden" aria-label="Anonymized copy file"
          onChange={e => { const f = e.target.files?.[0]; if (f) void upload(f) }} />
      </div>
    </div>
  )
}
