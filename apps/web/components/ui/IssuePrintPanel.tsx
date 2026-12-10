'use client'

// The printer's files for an issue: the articles bound into one PDF, and the
// cover with its spine.
import React from 'react'
import { Download } from 'lucide-react'
import { toast } from 'sonner'
import { PAPER_STOCKS } from '@pubflow/types'
import { trpc } from '@/lib/trpc-client'
import { Button } from '@/components/ui/Form'
import { formatDate } from '@/lib/utils'

const field = 'rounded-lg border border-gray-300 px-2 py-1.5 text-xs'

export function IssuePrintPanel({ issueId }: { issueId: string }) {
  const [pages, setPages] = React.useState('')
  const [caliper, setCaliper] = React.useState(String(PAPER_STOCKS[0].caliperUm))
  // When the issue PDF was last built, while waiting for a new one.
  const [waitingSince, setWaitingSince] = React.useState<{ before: string; until: number } | null>(null)
  const [coverPending, setCoverPending] = React.useState(false)

  const filesQ = trpc.issue.printFiles.useQuery({ issueId }, { refetchInterval: waitingSince || coverPending ? 3000 : false })
  const assembleM = trpc.issue.assemble.useMutation()
  const coverM = trpc.issue.makeCover.useMutation()
  const files = filesQ.data
  const stamp = `${files?.compiledAt ?? ''}|${files?.compileError ?? ''}`

  React.useEffect(() => {
    setCoverPending(files?.cover?.status === 'pending')
    if (waitingSince && (stamp !== waitingSince.before || Date.now() > waitingSince.until)) setWaitingSince(null)
  }, [filesQ.dataUpdatedAt]) // eslint-disable-line react-hooks/exhaustive-deps

  async function run(job: Promise<unknown>, then?: () => void) {
    try { await job; then?.(); await filesQ.refetch() }
    catch (e) { toast.error(e instanceof Error ? e.message : 'Could not start') }
  }

  if (!files) return null
  const cover = files.cover
  return (
    <div className="space-y-4 text-sm">
      <h4 className="text-xs font-semibold text-gray-700">For the printer</h4>

      <div className="space-y-1">
        <div className="flex flex-wrap items-center gap-3">
          <Button size="sm" variant="secondary" loading={assembleM.isPending || !!waitingSince}
            onClick={() => run(assembleM.mutateAsync({ issueId, pdfFormat: 'PDF_PRINT' }), () => setWaitingSince({ before: stamp, until: Date.now() + 180_000 }))}>
            {waitingSince ? 'Putting the issue together…' : 'Put the issue together'}
          </Button>
          {files.issueUrl && (
            <a href={files.issueUrl} target="_blank" rel="noreferrer" className="flex items-center gap-1 text-xs text-brand-600 hover:underline">
              <Download size={12} /> Issue PDF{files.compiledAt ? `, ${formatDate(files.compiledAt)}` : ''}
            </a>
          )}
        </div>
        {files.compileError && <p className="text-xs text-amber-700">{files.compileError}</p>}
      </div>

      <div className="space-y-1">
        <div className="flex flex-wrap items-end gap-3">
          <label className="text-xs text-gray-600">
            <span className="mb-1 block">Pages</span>
            <input type="number" min={2} max={3000} value={pages} onChange={e => setPages(e.target.value)}
              placeholder={files.issueUrl ? 'From the issue PDF' : ''} className={`${field} w-36`} />
          </label>
          <label className="text-xs text-gray-600">
            <span className="mb-1 block">Paper</span>
            <select value={caliper} onChange={e => setCaliper(e.target.value)} className={field}>
              {PAPER_STOCKS.map(p => <option key={p.label} value={p.caliperUm}>{p.label}</option>)}
            </select>
          </label>
          <Button size="sm" variant="secondary" loading={coverM.isPending || cover?.status === 'pending'} disabled={!pages && !files.issueUrl}
            onClick={() => run(coverM.mutateAsync({ issueId, caliperUm: Number(caliper), ...(pages ? { pages: Number(pages) } : {}) }))}>
            Make the cover
          </Button>
          {files.coverUrl && (
            <a href={files.coverUrl} target="_blank" rel="noreferrer" className="flex items-center gap-1 pb-1.5 text-xs text-brand-600 hover:underline">
              <Download size={12} /> Cover PDF
            </a>
          )}
        </div>
        {cover?.status === 'error' && <p className="text-xs text-red-600">{cover.error}</p>}
        {cover?.status === 'done' && (
          <>
            <p className="text-xs text-gray-600">
              {cover.pages} pages, {cover.spineMm} mm spine, {cover.widthMm} × {cover.heightMm} mm when trimmed. Check the paper thickness with the printer.
            </p>
            {cover.warnings.map(w => <p key={w} className="text-xs text-amber-700">{w}</p>)}
          </>
        )}
      </div>
    </div>
  )
}
