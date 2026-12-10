'use client'

// Figures and tables that seem to come from elsewhere, and whether someone
// has confirmed the permission (Submission.permissionsReport).
import { toast } from 'sonner'
import { trpc } from '@/lib/trpc-client'
import { usePrompt } from '@/components/ui/ConfirmDialog'
import { formatDate } from '@/lib/utils'

type Item = {
  key: string; label: string; text: string; state: 'needed' | 'stated'; reason: string
  cleared?: { by: string; at: string; note?: string }
}

export function PermissionFindings({ submissionId, items, onChange }: { submissionId: string; items: Item[]; onChange: () => void }) {
  const clearM = trpc.asset.clearPermission.useMutation()
  const { prompt, PromptDialog } = usePrompt()

  async function set(item: Item, cleared: boolean) {
    let note: string | null = null
    if (cleared) {
      note = await prompt({
        title: `Permission for ${item.label}`, label: 'How was it cleared? (optional, e.g. letter from publisher, CC BY)', confirmLabel: 'Mark as cleared',
      })
      if (note === null) return
    }
    try {
      await clearM.mutateAsync({ submissionId, key: item.key, cleared, note: note?.trim() || undefined })
      onChange()
    } catch (e) { toast.error(e instanceof Error ? e.message : 'Could not save') }
  }

  if (!items.length) return <p className="mt-1.5 text-xs text-gray-600">No figures or tables from other sources were found.</p>
  return (
    <>
      {PromptDialog}
      <ul className="mt-1.5 space-y-2 text-xs text-gray-600">
        {items.map(i => (
          <li key={i.key}>
            <p className={i.cleared ? '' : i.state === 'needed' ? 'text-amber-700' : ''}>
              <span className="font-medium">{i.label}:</span> {i.reason}
            </p>
            <p className="break-words text-gray-500">“{i.text}”</p>
            {i.cleared
              ? <p className="text-green-700">Cleared {formatDate(i.cleared.at)}{i.cleared.note ? `: ${i.cleared.note}` : ''}{' '}
                  <button disabled={clearM.isPending} onClick={() => set(i, false)} className="text-gray-500 hover:underline">Undo</button></p>
              : <button disabled={clearM.isPending} onClick={() => set(i, true)} className="font-medium text-blue-600 hover:underline">Mark as cleared</button>}
          </li>
        ))}
      </ul>
    </>
  )
}
