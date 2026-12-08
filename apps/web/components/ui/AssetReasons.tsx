// Why an asset is in its current state: automated QA findings, an
// unreadable file, an editor's revision request, or why no check applies.
// These were all stored in asset.metadata but never shown anywhere.
const TONE = {
  amber: 'bg-amber-50 border-amber-200 text-amber-800',
  red:   'bg-red-50 border-red-200 text-red-800',
  gray:  'bg-gray-50 border-gray-200 text-gray-600',
} as const

export function assetReasons(metadata: unknown): { tone: keyof typeof TONE; text: string }[] {
  const m = (metadata && typeof metadata === 'object' ? metadata : {}) as Record<string, any>
  const out: { tone: keyof typeof TONE; text: string }[] = []
  for (const issue of (m.validation?.issues ?? []) as string[]) out.push({ tone: 'amber', text: issue })
  if (m.error) out.push({ tone: 'red', text: String(m.error) })
  if (m.rejectionReason) out.push({ tone: 'amber', text: `Revision requested: ${m.rejectionReason}` })
  if (m.qa) out.push({ tone: 'gray', text: String(m.qa) })
  return out
}

export function AssetReasons({ metadata, className = '' }: { metadata: unknown; className?: string }) {
  const items = assetReasons(metadata)
  if (!items.length) return null
  return (
    <ul className={`space-y-1.5 ${className}`}>
      {items.map((r, i) => (
        <li key={i} className={`rounded-lg border px-3 py-2 text-xs ${TONE[r.tone]}`}>{r.text}</li>
      ))}
    </ul>
  )
}
