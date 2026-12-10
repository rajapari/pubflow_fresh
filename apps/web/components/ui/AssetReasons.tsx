'use client'

import { toast } from 'sonner'
import { trpc } from '@/lib/trpc-client'

// Why an asset is in its current state: automated QA findings, an
// unreadable file, an editor's revision request, or why no check applies.
// These were all stored in asset.metadata but never shown anywhere.
const TONE = {
  amber: 'bg-amber-50 border-amber-200 text-amber-800',
  red:   'bg-red-50 border-red-200 text-red-800',
  gray:  'bg-gray-50 border-gray-200 text-gray-600',
} as const

export function assetReasons(metadata: unknown, status?: string): { tone: keyof typeof TONE; text: string }[] {
  const m = (metadata && typeof metadata === 'object' ? metadata : {}) as Record<string, any>
  const out: { tone: keyof typeof TONE; text: string }[] = []
  for (const issue of (m.validation?.issues ?? []) as string[]) out.push({ tone: 'amber', text: issue })
  if (m.error) out.push({ tone: 'red', text: String(m.error) })
  if (m.rejectionReason) out.push({ tone: 'amber', text: `Revision requested: ${m.rejectionReason}` })
  if (status === 'PENDING' && m.validation && !m.validation.issues?.length && !m.error)
    out.push({ tone: 'gray', text: 'Passed the automatic checks. Waiting for a person to review it.' })
  if (m.qa) out.push({ tone: 'gray', text: String(m.qa) })
  return out
}

/** Problems the automatic checks found, for a warning before approving anyway. */
export const qaProblems = (metadata: unknown): string[] =>
  (metadata as { validation?: { issues?: string[] } } | null)?.validation?.issues ?? []

/** What to ask before approving a file with problems; null if it has none. */
export function approveWarning(asset: { filename: string; metadata?: unknown }) {
  const problems = qaProblems(asset.metadata)
  if (!problems.length) return null
  return {
    title: 'Approve despite the warning?',
    message: `${asset.filename}: ${problems.join(' ')}`,
    confirmLabel: 'Approve anyway',
    danger: true,
  }
}

/** Alt text, marked when a bot drafted it and nobody has checked it yet. */
export function AltText({ asset }: { asset: { altText?: string | null; metadata?: unknown } }) {
  if (!asset.altText) return null
  const draft = (asset.metadata as { altTextDraft?: { needsReview?: boolean } } | null)?.altTextDraft?.needsReview
  return (
    <p className="text-xs text-gray-600">
      <strong>Alt text:</strong> {asset.altText}{' '}
      {draft && <span className="ml-1 rounded bg-amber-100 px-1.5 py-0.5 text-amber-800">AI draft, please check</span>}
    </p>
  )
}

/** The PDF the image bot made from an EPS or SVG drawing. */
export function VectorPdf({ assetId }: { assetId: string }) {
  const m = trpc.asset.getDownloadUrl.useMutation()
  return (
    <button type="button" disabled={m.isPending} className="text-xs font-medium text-brand-600 hover:underline disabled:opacity-50"
      onClick={async () => {
        try { window.open((await m.mutateAsync({ id: assetId, which: 'pdf' })).url, '_blank') }
        catch (e) { toast.error(e instanceof Error ? e.message : 'Could not get the file') }
      }}>
      Download as PDF
    </button>
  )
}

export function AssetReasons({ metadata, status, className = '' }: { metadata: unknown; status?: string; className?: string }) {
  const items = assetReasons(metadata, status)
  if (!items.length) return null
  return (
    <ul className={`space-y-1.5 ${className}`}>
      {items.map((r, i) => (
        <li key={i} className={`rounded-lg border px-3 py-2 text-xs ${TONE[r.tone]}`}>{r.text}</li>
      ))}
    </ul>
  )
}
