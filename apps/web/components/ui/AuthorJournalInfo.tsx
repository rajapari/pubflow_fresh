'use client'

// What an author needs from a journal's production setup when submitting:
// the author kit downloads (templates, guideline PDFs) and the licences the
// journal offers, with its default pre-selected.
import React from 'react'
import { toast } from 'sonner'
import { Download, FileText } from 'lucide-react'
import { LICENSE_OPTIONS } from '@pubflow/types'
import { trpc } from '@/lib/trpc-client'
import { formatBytes } from '@/lib/utils'

export function useAuthorInfo(publicationId: string | null | undefined) {
  return trpc.publisher.authorInfo.useQuery(
    { publicationId: publicationId ?? '' },
    { enabled: !!publicationId, staleTime: 5 * 60_000 },
  )
}

/** The journal's licence choices (all licences if the setup can't be read). */
export function licenceOptions(info: ReturnType<typeof useAuthorInfo>['data']) {
  if (!info) return LICENSE_OPTIONS
  const allowed = new Set(info.licences.map(l => l.value))
  return LICENSE_OPTIONS.filter(o => allowed.has(o.value))
}

export function AuthorKitList({ publicationId }: { publicationId: string | null | undefined }) {
  const infoQ = useAuthorInfo(publicationId)
  const utils = trpc.useUtils()
  const files = infoQ.data?.authorKit ?? []
  if (files.length === 0) return null

  const download = async (id: string) => {
    try {
      const { url } = await utils.setupFile.downloadUrl.fetch({ id }, { staleTime: 0 })
      window.open(url, '_blank')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not download the file')
    }
  }

  return (
    <div className="rounded-lg border border-blue-200 bg-blue-50 p-4">
      <p className="mb-2 flex items-center gap-2 text-xs font-semibold text-blue-800">
        <FileText size={14} className="shrink-0 text-blue-600" /> Author kit — templates and instructions from the journal
      </p>
      <ul className="space-y-1">
        {files.map(f => (
          <li key={f.id}>
            <button type="button" onClick={() => download(f.id)}
              className="inline-flex items-center gap-1.5 text-sm text-blue-700 hover:underline">
              <Download size={13} /> {f.name}
              <span className="text-xs text-blue-500">({f.filename}, {formatBytes(f.size)})</span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  )
}
