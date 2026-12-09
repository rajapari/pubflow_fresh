'use client'

// Setup files for a publisher, a journal or an issue: logos, covers, author
// kits, licensed fonts and ICC colour profiles. Upload is two-step (reserve,
// PUT to storage, confirm) and the server checks the real bytes on confirm.
import React, { useRef, useState } from 'react'
import { toast } from 'sonner'
import { Download, Trash2, Upload } from 'lucide-react'
import { trpc } from '@/lib/trpc-client'
import { useConfirm } from '@/components/ui/ConfirmDialog'
import { formatBytes } from '@/lib/utils'

export type FileKind = 'LOGO' | 'COVER' | 'AUTHOR_KIT' | 'FONT' | 'ICC_PROFILE'
export type FileScope = { publisherId: string } | { publicationId: string } | { issueId: string }

type SetupFile = {
  id: string; kind: FileKind; name: string; filename: string; size: number
  publisherId: string | null; publicationId: string | null; issueId: string | null
}

// Mirrors the server's RULES in apps/api/src/routers/setupFile.ts.
export const KIND_INFO: Record<FileKind, { title: string; help: string; accept: string; single: boolean; image: boolean }> = {
  LOGO: {
    title: 'Logo', single: true, image: true, accept: '.png,.jpg,.jpeg,.webp',
    help: 'Shown on the public journal pages. PNG, JPEG or WebP, up to 10 MB.',
  },
  COVER: {
    title: 'Cover image', single: true, image: true, accept: '.png,.jpg,.jpeg,.webp',
    help: 'Shown on the public pages and used as the EPUB cover (PNG or JPEG for EPUB). Up to 20 MB.',
  },
  AUTHOR_KIT: {
    title: 'Author kit', single: false, image: false,
    accept: '.docx,.dotx,.doc,.dot,.odt,.ott,.pdf,.zip,.tex,.cls,.sty,.bst,.bib,.txt,.md',
    help: 'Word/LaTeX templates, guideline PDFs and sample files authors can download when they submit. Up to 50 MB each.',
  },
  FONT: {
    title: 'Fonts', single: false, image: false, accept: '.otf,.ttf,.ttc',
    help: 'Licensed fonts for typesetting (OpenType or TrueType). Make sure your licence allows embedding in PDFs. Only production staff can download them.',
  },
  ICC_PROFILE: {
    title: 'ICC colour profiles', single: false, image: false, accept: '.icc,.icm',
    help: 'Your printer’s output profile, if it isn’t one of the standard ones. Choose it under Colour & CMYK.',
  },
}

export function SetupFilesPanel({
  scope, kind, canEdit, inherited = false, compact = false,
}: { scope: FileScope; kind: FileKind; canEdit: boolean; inherited?: boolean; compact?: boolean }) {
  const info = KIND_INFO[kind]
  const utils = trpc.useUtils()
  const listQ = trpc.setupFile.list.useQuery({ ...scope, kind, inherited })
  const getUrl = trpc.setupFile.getUploadUrl.useMutation()
  const confirmM = trpc.setupFile.confirmUpload.useMutation()
  const deleteM = trpc.setupFile.delete.useMutation()
  const { confirm, ConfirmDialog } = useConfirm()
  const fileRef = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState(false)
  const [preview, setPreview] = useState<string | null>(null)

  const files = (listQ.data ?? []) as SetupFile[]
  const own = files.filter(f => !('publicationId' in scope && f.publisherId))
  const fromPublisher = files.filter(f => 'publicationId' in scope && f.publisherId)

  // Image previews: fetch a short-lived URL for the current logo/cover.
  const current = info.image ? own[0] : undefined
  React.useEffect(() => {
    let live = true
    setPreview(null)
    if (current) {
      utils.setupFile.downloadUrl.fetch({ id: current.id }, { staleTime: 0 })
        .then(r => { if (live) setPreview(r.url) })
        .catch(() => {})
    }
    return () => { live = false }
  }, [current?.id]) // eslint-disable-line react-hooks/exhaustive-deps

  const refresh = () => utils.setupFile.list.invalidate()

  const upload = async (file: File) => {
    setBusy(true)
    try {
      const { uploadId, uploadUrl, mimeType } = await getUrl.mutateAsync({ ...scope, kind, filename: file.name, size: file.size })
      const res = await fetch(uploadUrl, { method: 'PUT', body: file, headers: { 'Content-Type': mimeType } })
      if (!res.ok) throw new Error('Upload failed — please try again')
      await confirmM.mutateAsync({ uploadId })
      toast.success(info.single && own.length ? `${info.title} replaced` : `"${file.name}" uploaded`)
      refresh()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Upload failed')
    } finally {
      setBusy(false)
      if (fileRef.current) fileRef.current.value = ''
    }
  }

  const download = async (f: SetupFile) => {
    try {
      const { url } = await utils.setupFile.downloadUrl.fetch({ id: f.id }, { staleTime: 0 })
      window.open(url, '_blank')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not download the file')
    }
  }

  const remove = async (f: SetupFile) => {
    if (!(await confirm({ title: `Delete ${f.name}?`, message: `"${f.filename}" will be deleted.`, confirmLabel: 'Delete', danger: true }))) return
    try {
      await deleteM.mutateAsync({ id: f.id })
      toast.success('File deleted')
      refresh()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not delete the file')
    }
  }

  const row = (f: SetupFile, editable: boolean) => (
    <li key={f.id} className="flex items-center justify-between gap-3 px-3 py-2 text-sm">
      <div className="min-w-0">
        <p className="truncate font-medium text-gray-900">
          {f.name}
          {fromPublisher.includes(f) && (
            <span className="ml-2 rounded-full bg-gray-100 px-2 py-0.5 text-xs font-normal text-gray-600">from publisher</span>
          )}
        </p>
        <p className="truncate text-xs text-gray-500">{f.filename} · {formatBytes(f.size)}</p>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <button onClick={() => download(f)} className="rounded p-1 text-gray-500 hover:bg-gray-100" aria-label={`Download ${f.name}`}>
          <Download size={14} />
        </button>
        {editable && (
          <button onClick={() => remove(f)} className="rounded p-1 text-red-500 hover:bg-red-50" aria-label={`Delete ${f.name}`}>
            <Trash2 size={14} />
          </button>
        )}
      </div>
    </li>
  )

  return (
    <div className={compact ? 'space-y-2' : 'p-5 space-y-3'}>
      {ConfirmDialog}
      <div className="flex items-start justify-between gap-4">
        <div>
          <h3 className="text-sm font-semibold text-gray-900">{info.title}</h3>
          <p className="mt-0.5 text-xs text-gray-500">{info.help}</p>
        </div>
        {canEdit && (
          <>
            <input
              ref={fileRef} type="file" accept={info.accept} className="hidden"
              onChange={e => { const f = e.target.files?.[0]; if (f) void upload(f) }}
            />
            <button
              onClick={() => fileRef.current?.click()} disabled={busy}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-gray-300 bg-white px-3 py-1.5 text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50"
            >
              <Upload size={13} />
              {busy ? 'Uploading…' : info.single && own.length ? 'Replace' : 'Upload'}
            </button>
          </>
        )}
      </div>

      {listQ.isLoading ? (
        <p className="text-xs text-gray-400">Loading…</p>
      ) : info.image ? (
        current ? (
          <div className="flex items-center gap-4">
            {preview
              // eslint-disable-next-line @next/next/no-img-element
              ? <img src={preview} alt={info.title} className="h-24 max-w-[12rem] rounded border border-gray-200 object-contain bg-gray-50" />
              : <div className="h-24 w-20 rounded border border-gray-200 bg-gray-50" />}
            <ul className="flex-1 divide-y divide-gray-100 rounded-lg border border-gray-200">{row(current, canEdit)}</ul>
          </div>
        ) : fromPublisher[0] ? (
          <ul className="divide-y divide-gray-100 rounded-lg border border-gray-200">{row(fromPublisher[0], false)}</ul>
        ) : (
          <p className="text-xs text-gray-400">None uploaded yet.</p>
        )
      ) : files.length === 0 ? (
        <p className="text-xs text-gray-400">None uploaded yet.</p>
      ) : (
        <ul className="divide-y divide-gray-100 rounded-lg border border-gray-200">
          {own.map(f => row(f, canEdit))}
          {fromPublisher.map(f => row(f, false))}
        </ul>
      )}
    </div>
  )
}
