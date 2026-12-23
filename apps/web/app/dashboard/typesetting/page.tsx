'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { Type, Play, Download, RefreshCw, XCircle, Info } from 'lucide-react'
import { toast } from 'sonner'
import { ContentMasterPanel } from '@/components/ui/ContentMasterPanel'
import { trpc } from '@/components/providers'
import { StatusBadge } from '@/components/ui/StatusBadge'
import { Modal } from '@/components/ui/Modal'
import { isForbidden, NoAccess } from '@/components/ui/NoAccess'
import { formatDate, formatLabel, engineLabel } from '@/lib/utils'

const STATUS_TABS = [
  { key: undefined,      label: 'All Production' },
  { key: 'TYPESETTING',  label: 'Typesetting' },
  { key: 'PROOF_REVIEW', label: 'Proof Review' },
  { key: 'ASSEMBLY',     label: 'Assembly' },
  { key: 'APPROVED',     label: 'Approved' },
] as const

const JOB_STATUS_COLOR: Record<string, string> = {
  QUEUED:     'bg-gray-100 text-gray-600',
  PROCESSING: 'bg-blue-100 text-blue-700',
  COMPLETED:  'bg-green-100 text-green-700',
  FAILED:     'bg-red-100 text-red-700',
  RETRYING:   'bg-orange-100 text-orange-700',
}

// Formats supported by each engine (for UI validation) — must match the
// backend's own validation in apps/api/src/routers/typesetting.ts exactly.
// PANDOC intentionally has no PDF_PRINT/PDF_WEB: services/pandoc's image
// never installs a TeX engine, so the backend always rejects that
// combination with a BAD_REQUEST. This list used to claim Pandoc supported
// PDF too, so the dialog's own default (PANDOC + PDF_PRINT) picked a
// combination that was guaranteed to fail the moment it was submitted.
const ENGINE_FORMATS: Record<string, string[]> = {
  PANDOC: ['EPUB', 'HTML', 'JATS_XML'],
  LATEX:  ['PDF_PRINT', 'PDF_WEB'],
  SCRIBUS:['PDF_PRINT', 'PDF_WEB'],
}

// Lazy download button — fetches a signed URL only when clicked
function DownloadButton({ outputId }: { outputId: string }) {
  const [enabled, setEnabled] = useState(false)
  const urlQ = trpc.typesetting.getOutputDownloadUrl.useQuery({ outputId }, { enabled })

  useEffect(() => {
    if (urlQ.data?.url) {
      window.open(urlQ.data.url, '_blank')
      setEnabled(false)
    }
  }, [urlQ.data?.url])

  return (
    <button
      onClick={() => setEnabled(true)}
      disabled={urlQ.isLoading}
      className="flex items-center gap-1 text-xs font-medium text-brand-600 hover:text-brand-800 hover:underline disabled:opacity-50"
      title={`Download ${urlQ.data?.format ?? 'output'}`}
    >
      {urlQ.isLoading
        ? <RefreshCw size={12} className="animate-spin" />
        : <Download size={12} />}
      Download
    </button>
  )
}

interface TriggerModal { submissionId: string; title: string }

type Engine = 'LATEX' | 'PANDOC' | 'SCRIBUS'
const ENGINES: Engine[] = ['PANDOC', 'LATEX', 'SCRIBUS']
type OutputFmt = 'PDF_PRINT' | 'PDF_WEB' | 'EPUB' | 'HTML' | 'JATS_XML'

// JATS/EPUB validation result (XML & EPUB rules of the journal). Warnings
// and errors are also emailed to whoever generated the file.
function ValidationNote({ report }: { report: any }) {
  if (!report?.status) return null
  const issues = (Array.isArray(report.checks) ? report.checks : [])
    .filter((c: any) => c.level === 'warning' || c.level === 'error')
  const style: Record<string, string> = {
    pass: 'text-green-700', warn: 'text-amber-700', fail: 'text-red-700', error: 'text-red-700', pending: 'text-gray-500',
  }
  const label: Record<string, string> = {
    pass: 'Validation passed', warn: 'Validation passed with warnings', fail: 'Validation failed',
    error: 'Validation could not run', pending: 'Validating…',
  }
  return (
    <div className="mt-1.5 border-t border-gray-100 pt-1.5 text-xs">
      <p className={`font-medium ${style[report.status] ?? 'text-gray-600'}`}>{label[report.status] ?? report.status}</p>
      {issues.length > 0 && (
        <ul className="mt-0.5 space-y-0.5">
          {issues.map((c: any, i: number) => (
            <li key={i} className={c.level === 'error' ? 'text-red-600' : 'text-amber-700'}>
              {c.level === 'error' ? 'Error' : 'Warning'}: {c.message ?? c.code}
            </li>
          ))}
        </ul>
      )}
      {report.status === 'error' && report.error && <p className="text-red-600">{String(report.error).slice(0, 200)}</p>}
    </div>
  )
}

// OBS-41: the print PDF's preflight result, which decides whether the paper
// can go to proof. It arrives after the file does.
function PreflightNote({ report, made }: { report: any; made: Date }) {
  const row = 'mt-1.5 border-t border-gray-100 pt-1.5 text-xs'
  if (!report?.status || report.status === 'pending')
    return <p className={`${row} text-gray-500`}>{Date.now() - made.getTime() < PREFLIGHT_WAIT_MS ? 'Preflight: checking…' : 'Preflight has not reported. Generate the print PDF again if this stays.'}</p>
  const issues = (Array.isArray(report.checks) ? report.checks : []).filter((c: any) => c.status === 'warn' || c.status === 'fail')
  const label: Record<string, [string, string]> = {
    pass: ['Preflight passed', 'text-green-700'], warn: ['Preflight passed with warnings', 'text-amber-700'],
    fail: ['Preflight failed: this PDF can’t go to proof', 'text-red-700'], error: ['Preflight could not run', 'text-red-700'],
  }
  const [text, colour] = label[report.status] ?? [`Preflight: ${report.status}`, 'text-gray-600']
  return (
    <div className={row}>
      <p className={`font-medium ${colour}`}>{text}</p>
      {issues.length > 0 && (
        <ul className="mt-0.5 space-y-0.5">
          {issues.map((c: any) => <li key={c.id} className={c.status === 'fail' ? 'text-red-600' : 'text-amber-700'}><span className="font-medium">{c.label}:</span> {c.detail}</li>)}
        </ul>
      )}
    </div>
  )
}
const PREFLIGHT_WAIT_MS = 5 * 60_000
const madeAt = (o: { generatedAt?: string | Date | null; createdAt: string | Date }) => new Date(o.generatedAt ?? o.createdAt)

// Layout and accessibility advice: only the points worth a look are listed.
function CheckNote({ title, report }: { title: string; report: any }) {
  if (!report?.status) return null
  const issues = (Array.isArray(report.checks) ? report.checks : []).filter((c: any) => c.status === 'warn')
  const row = 'mt-1.5 border-t border-gray-100 pt-1.5 text-xs'
  if (report.status === 'error') return <p className={`${row} text-gray-500`}>{title} could not be checked</p>
  if (!issues.length) return <p className={`${row} font-medium text-green-700`}>{title}: no problems found</p>
  return (
    <details className={row}>
      <summary className="cursor-pointer font-medium text-amber-700">{title}: {issues.length} point{issues.length === 1 ? '' : 's'} to look at</summary>
      <ul className="mt-1 space-y-0.5 text-gray-700">
        {issues.map((c: any) => <li key={c.id}><span className="font-medium">{c.label}:</span> {c.detail}</li>)}
      </ul>
    </details>
  )
}

export default function TypesettingPage() {
  const [statusTab, setStatusTab] = useState<string | undefined>(undefined)
  const [page, setPage]           = useState(1)
  const [triggerModal, setTriggerModal] = useState<TriggerModal | null>(null)
  // LATEX + PDF_PRINT, not PANDOC + PDF_PRINT: Pandoc can't produce PDF at
  // all (see ENGINE_FORMATS above), so the dialog must open on a real,
  // working combination rather than one the backend immediately rejects.
  const [engine, setEngine]             = useState<Engine>('LATEX')
  const [outputFormat, setOutputFormat] = useState<OutputFmt>('PDF_PRINT')
  const [expandedId, setExpandedId]     = useState<string | null>(null)

  const submissionsQ = trpc.typesetting.listSubmissions.useQuery({ status: statusTab as any, page, limit: 20 })
  const triggerM     = trpc.typesetting.triggerJob.useMutation()
  const utils        = trpc.useUtils()
  // Jobs finish in the background; without polling the panel kept showing
  // QUEUED (from the 60s query cache) long after a job had completed or
  // failed. A plain boolean rather than a refetchInterval callback: the
  // callback's inferred tRPC query type is too deep for the type checker.
  const [jobsRunning, setJobsRunning] = useState(false)
  const outputsQ     = trpc.typesetting.listOutputs.useQuery(
    { submissionId: expandedId! },
    { enabled: !!expandedId, refetchInterval: jobsRunning ? 3000 : false }
  )
  useEffect(() => {
    const outputs = outputsQ.data as Array<{ status: string; format: string; preflightReport: any; generatedAt: string | null; createdAt: string }> | undefined
    // OBS-41: also keep looking while a new print PDF waits for preflight.
    const awaitingPreflight = (o: NonNullable<typeof outputs>[number]) =>
      o.format === 'PDF_PRINT' && o.status === 'COMPLETED' && (!o.preflightReport?.status || o.preflightReport.status === 'pending')
      && Date.now() - madeAt(o).getTime() < PREFLIGHT_WAIT_MS
    setJobsRunning(!!outputs?.some(o => o.status === 'QUEUED' || o.status === 'PROCESSING' || awaitingPreflight(o)))
  }, [outputsQ.data])

  const jatsSelected = outputFormat === 'JATS_XML'
  const enginesForFormat = ENGINES.filter(e => ENGINE_FORMATS[e].includes(outputFormat))
  // The engine dropdown only lists engines that support the chosen format,
  // so a stored engine that doesn't is never what's on screen. This used to
  // submit the stored value anyway: switch the format to HTML and the
  // dropdown showed Pandoc while the job went out as "LATEX for HTML".
  // Derive what's actually submitted from what's actually shown.
  const effectiveEngine: Engine = enginesForFormat.includes(engine) ? engine : enginesForFormat[0]!

  const handleFormatChange = (f: OutputFmt) => {
    setOutputFormat(f)
    const supported = ENGINES.filter(e => ENGINE_FORMATS[e].includes(f))
    if (!supported.includes(engine)) setEngine(supported[0]!)
  }

  async function handleTrigger() {
    if (!triggerModal) return
    try {
      await triggerM.mutateAsync({
        submissionId: triggerModal.submissionId,
        engine:       effectiveEngine,
        outputFormat,
      })
      toast.success(`${formatLabel(outputFormat)} is being generated with ${engineLabel(effectiveEngine)}`)
      setTriggerModal(null)
      submissionsQ.refetch()
      utils.typesetting.listOutputs.invalidate({ submissionId: triggerModal.submissionId })
    } catch (err: any) {
      toast.error(err.message ?? 'Failed to queue job')
    }
  }

  const pages = Math.ceil((submissionsQ.data?.total ?? 0) / 20)

  if (isForbidden(submissionsQ.error)) return <NoAccess />

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-2xl font-semibold text-gray-900">Typesetting</h1>
        <p className="mt-1 text-sm text-gray-500">Generate production outputs and monitor job status</p>
      </div>

      {/* Tabs */}
      <div className="flex gap-1 border-b border-gray-200">
        {STATUS_TABS.map(t => (
          <button
            key={String(t.key)}
            onClick={() => { setStatusTab(t.key); setPage(1) }}
            className={[
              'px-4 py-2 text-sm font-medium border-b-2 transition-colors',
              statusTab === t.key
                ? 'border-brand-500 text-brand-600'
                : 'border-transparent text-gray-500 hover:text-gray-700',
            ].join(' ')}
          >
            {t.label}
          </button>
        ))}
      </div>

      {submissionsQ.isLoading ? (
        <div className="flex items-center justify-center py-16">
          <div className="h-6 w-6 animate-spin rounded-full border-2 border-brand-500 border-t-transparent" />
        </div>
      ) : !submissionsQ.data?.submissions.length ? (
        <div className="flex flex-col items-center rounded-xl border border-dashed border-gray-300 py-16">
          <Type size={40} className="text-gray-300 mb-3" />
          <p className="text-sm text-gray-500">No submissions in this stage</p>
        </div>
      ) : (
        <>
          <div className="space-y-3">
            {(submissionsQ.data.submissions as any[]).map((sub: any) => (
              <div key={sub.id} className="rounded-xl border border-gray-200 bg-white overflow-hidden">
                <div className="flex items-center gap-4 p-4">
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 mb-1">
                      <Link href={`/dashboard/submissions/${sub.id}`} className="font-medium text-gray-900 hover:text-brand-600 truncate">
                        {sub.title}
                      </Link>
                      <StatusBadge status={sub.status} />
                    </div>
                    <div className="flex gap-3 text-xs text-gray-400">
                      <span>{sub.publication?.title}</span>
                      <span>{sub.author?.firstName} {sub.author?.lastName}</span>
                      <span>{sub._count?.outputs ?? 0} output{sub._count?.outputs !== 1 ? 's' : ''}</span>
                    </div>
                  </div>
                  <div className="flex shrink-0 gap-2">
                    {/* A published article's files are part of the record. */}
                    {sub.status !== 'PUBLISHED' && <button
                      onClick={() => setTriggerModal({ submissionId: sub.id, title: sub.title })}
                      className="flex items-center gap-1.5 rounded-lg bg-brand-50 px-3 py-1.5 text-xs font-medium text-brand-700 hover:bg-brand-100 transition-colors"
                    >
                      <Play size={12} /> Generate Output
                    </button>}
                    <button
                      onClick={() => setExpandedId(expandedId === sub.id ? null : sub.id)}
                      className="flex items-center gap-1.5 rounded-lg bg-gray-100 px-3 py-1.5 text-xs font-medium text-gray-600 hover:bg-gray-200 transition-colors"
                    >
                      {expandedId === sub.id ? 'Hide' : 'Show'} Outputs
                    </button>
                  </div>
                </div>

                {/* Outputs panel */}
                {expandedId === sub.id && (
                  <div className="border-t border-gray-100 bg-gray-50 p-4">
                    <ContentMasterPanel submissionId={sub.id} />
                    {outputsQ.isLoading ? (
                      <div className="flex items-center gap-2 text-sm text-gray-400">
                        <RefreshCw size={14} className="animate-spin" /> Loading outputs…
                      </div>
                    ) : !outputsQ.data?.length ? (
                      <p className="text-sm text-gray-400">
                        No outputs generated yet.{sub.status !== 'PUBLISHED' && <> Click &ldquo;Generate Output&rdquo; to start.</>}
                      </p>
                    ) : (
                      <div className="space-y-2">
                        {(outputsQ.data as any[]).map((out: any) => (
                          <div key={out.id} className="rounded-lg border border-gray-200 bg-white px-3 py-2">
                          <div className="flex items-center justify-between">
                            <div className="flex items-center gap-3">
                              <span className={`rounded px-2 py-0.5 text-xs font-medium ${JOB_STATUS_COLOR[out.status] ?? ''}`}>
                                {out.status}
                              </span>
                              <span className="text-sm font-medium text-gray-700">
                                {formatLabel(out.format)}
                              </span>
                              <span className="text-xs text-gray-400">via {engineLabel(out.engine)}</span>
                            </div>
                            <div className="flex items-center gap-3">
                              {out.generatedAt && (
                                <span className="text-xs text-gray-400">{formatDate(out.generatedAt)}</span>
                              )}
                              {out.fileSizeBytes > 0 && out.status === 'COMPLETED' && (
                                <span className="text-xs text-gray-400">
                                  {(out.fileSizeBytes / 1024).toFixed(0)} KB
                                </span>
                              )}
                              {out.status === 'COMPLETED' && out.minioKey && (
                                <DownloadButton outputId={out.id} />
                              )}
                              {out.status === 'FAILED' && out.errorMessage && (
                                <span className="text-xs text-red-500" title={out.errorMessage}>
                                  {out.errorMessage.slice(0, 60)}{out.errorMessage.length > 60 ? '…' : ''}
                                </span>
                              )}
                            </div>
                          </div>
                          {out.format === 'PDF_PRINT' && out.status === 'COMPLETED' && <PreflightNote report={out.preflightReport} made={madeAt(out)} />}
                          <ValidationNote report={out.validationReport} />
                          <CheckNote title="Page layout" report={out.layoutReport} />
                          <CheckNote title="Accessibility" report={out.accessibilityReport} />
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            ))}
          </div>

          {pages > 1 && (
            <div className="flex items-center justify-between">
              <p className="text-xs text-gray-500">Page {page} of {pages}</p>
              <div className="flex gap-2">
                <button onClick={() => setPage(p => Math.max(1, p - 1))} disabled={page === 1}
                  className="rounded border border-gray-200 px-3 py-1 text-xs disabled:opacity-40 hover:bg-gray-50">
                  Previous
                </button>
                <button onClick={() => setPage(p => Math.min(pages, p + 1))} disabled={page === pages}
                  className="rounded border border-gray-200 px-3 py-1 text-xs disabled:opacity-40 hover:bg-gray-50">
                  Next
                </button>
              </div>
            </div>
          )}
        </>
      )}

      {/* Generate output modal */}
      {triggerModal && (
        <Modal onClose={() => setTriggerModal(null)}>
          <div className="flex items-center justify-between mb-4">
            <h2 className="text-lg font-semibold text-gray-900">Generate Output</h2>
            <button onClick={() => setTriggerModal(null)} className="text-gray-400 hover:text-gray-600">
              <XCircle size={20} />
            </button>
          </div>

          <p className="text-sm text-gray-600 mb-5 truncate font-medium">{triggerModal.title}</p>

          <div className="space-y-4">
            <div>
              <label htmlFor="output-format-select" className="block text-xs font-medium text-gray-700 mb-1.5">Output Format</label>
              <select
                id="output-format-select"
                value={outputFormat}
                onChange={e => handleFormatChange(e.target.value as OutputFmt)}
                className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-brand-500"
              >
                {/* OBS-34: no trim, bleed or crop marks until J1 (print specification). */}
                <option value="PDF_PRINT">PDF (Print) — checked by preflight; same layout as the web PDF for now</option>
                <option value="PDF_WEB">PDF (Web) — optimised for screen</option>
                <option value="EPUB">EPUB — e-reader format</option>
                <option value="HTML">HTML — web publication</option>
                <option value="JATS_XML">JATS XML — PubMed / CrossRef indexing</option>
              </select>
            </div>

            <div>
              <label htmlFor="output-engine-select" className="block text-xs font-medium text-gray-700 mb-1.5">
                Layout Engine
                {enginesForFormat.length === 1 && (
                  <span className="ml-1 font-normal text-gray-400">(the only engine for this format)</span>
                )}
              </label>
              <select
                id="output-engine-select"
                value={effectiveEngine}
                onChange={e => setEngine(e.target.value as Engine)}
                disabled={enginesForFormat.length === 1}
                className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-brand-500 disabled:bg-gray-50 disabled:text-gray-400"
              >
                {enginesForFormat.map(e => (
                  <option key={e} value={e}>
                    {e === 'PANDOC'  ? 'Pandoc — fast, multi-format'     : ''}
                    {e === 'LATEX'   ? 'LaTeX — high-quality PDF'         : ''}
                    {e === 'SCRIBUS' ? 'Scribus — professional layout'    : ''}
                  </option>
                ))}
              </select>
            </div>

            {jatsSelected && (
              <div className="flex gap-2 rounded-lg border border-blue-200 bg-blue-50 px-3 py-2.5 text-xs text-blue-700">
                <Info size={14} className="shrink-0 mt-0.5" />
                <span>
                  JATS XML is the standard format for PubMed, CrossRef, and PMC indexing.
                  Pandoc converts DOCX/ODT manuscripts to JATS 1.3 with metadata headers.
                  The resulting <code>.xml</code> file can be submitted directly to CrossRef Metadata Plus.
                </span>
              </div>
            )}
          </div>

          <div className="mt-6 flex gap-3">
            <button
              onClick={handleTrigger}
              disabled={triggerM.isPending}
              className="flex-1 flex items-center justify-center gap-2 rounded-lg bg-brand-500 px-4 py-2 text-sm font-medium text-white hover:bg-brand-600 disabled:opacity-50 transition-colors"
            >
              <Play size={14} />
              {triggerM.isPending ? 'Queuing…' : 'Queue Job'}
            </button>
            <button
              onClick={() => setTriggerModal(null)}
              className="flex-1 rounded-lg border border-gray-300 px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50"
            >
              Cancel
            </button>
          </div>
        </Modal>
      )}
    </div>
  )
}
