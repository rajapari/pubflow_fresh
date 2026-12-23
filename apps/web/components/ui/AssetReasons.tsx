'use client'

import { useState } from 'react'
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
  if (m.captionCheck)
    out.push({ tone: 'amber', text: `This file replaced ${m.captionCheck.previousFile ?? 'an earlier one'}. Check that the caption and alt text still fit it.` })
  return out
}

/** Problems the automatic checks found, for a warning before approving anyway. */
export const qaProblems = (metadata: unknown): string[] =>
  (metadata as { validation?: { issues?: string[] } } | null)?.validation?.issues ?? []

/** What to ask before approving a file with problems; null if it has none. */
export function approveWarning(asset: { filename: string; metadata?: unknown; caption?: string | null }) {
  const problems = qaProblems(asset.metadata)
  // OBS-42: a replacement keeps the old caption; approving confirms it fits.
  const replaced = (asset.metadata as { captionCheck?: unknown } | null)?.captionCheck
  if (replaced && !problems.length) return {
    title: 'Does the caption still fit?',
    message: `${asset.filename} replaced an earlier file. Caption: “${asset.caption || '(none)'}”. Approve only if the caption and alt text fit the new file; otherwise edit them first.`,
    confirmLabel: 'They fit: approve',
  }
  if (!problems.length) return null
  return {
    title: 'Approve despite the warning?',
    message: `${asset.filename}: ${problems.join(' ')}`,
    confirmLabel: 'Approve anyway',
    danger: true,
  }
}

/** OBS-42: correct a figure's label, caption and alt text (a replacement
 *  file keeps the old ones). Saving clears the "check the caption" flag. */
export function FigureDetailsEditor({ asset, onSaved }: {
  asset: { id: string; figureLabel?: string | null; caption?: string | null; altText?: string | null; metadata?: unknown }
  onSaved: () => void
}) {
  const [open, setOpen] = useState(false)
  const [label, setLabel] = useState(asset.figureLabel ?? '')
  const [caption, setCaption] = useState(asset.caption ?? '')
  const [alt, setAlt] = useState(asset.altText ?? '')
  const save = trpc.asset.updateDetails.useMutation()
  const flagged = !!(asset.metadata as { captionCheck?: unknown } | null)?.captionCheck
  const submit = async () => {
    try {
      await save.mutateAsync({ id: asset.id, figureLabel: label, caption, altText: alt })
      toast.success('Figure details saved')
      setOpen(false); onSaved()
    } catch (err: any) { toast.error(err.message ?? 'Could not save') }
  }
  if (!open) return (
    <button onClick={() => { setLabel(asset.figureLabel ?? ''); setCaption(asset.caption ?? ''); setAlt(asset.altText ?? ''); setOpen(true) }}
      className={`mt-1 text-xs hover:underline ${flagged ? 'font-medium text-amber-700' : 'text-gray-600'}`}>
      {flagged ? 'Check the caption and alt text' : 'Edit label, caption and alt text'}
    </button>
  )
  const field = 'mt-0.5 w-full rounded border border-gray-300 px-2 py-1 text-sm'
  return (
    <div className="mt-2 space-y-2 rounded border border-gray-200 bg-gray-50 p-2 text-xs">
      <label className="block">Label<input className={field} value={label} onChange={e => setLabel(e.target.value)} /></label>
      <label className="block">Caption<textarea className={field} rows={2} value={caption} onChange={e => setCaption(e.target.value)} /></label>
      <label className="block">Alt text<textarea className={field} rows={2} value={alt} onChange={e => setAlt(e.target.value)} /></label>
      <p className="text-gray-500">Once the figure is approved, the typeset PDF, EPUB and HTML use this file with this label, caption and alt text, in place of the manuscript&apos;s figure with the same number. A change makes earlier PDFs out of date.</p>
      <div className="flex gap-3">
        <button onClick={submit} disabled={save.isPending} className="font-medium text-blue-700 hover:underline">
          {flagged ? 'Save (they fit the new file)' : 'Save'}
        </button>
        <button onClick={() => setOpen(false)} className="text-gray-500 hover:underline">Cancel</button>
      </div>
    </div>
  )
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
