'use client'

import { useState } from 'react'
import Link from 'next/link'
import { AlertSignup } from '@/components/ui/AlertSignup'
import { Download, ExternalLink, FileText, RefreshCw } from 'lucide-react'
import { trpc } from '@/components/providers'
import { isValidOrcid } from '@pubflow/types'
import { formatLongDate, issueLabel } from '@/lib/utils'

const FORMAT_LABEL: Record<string, string> = {
  PDF_PRINT: 'PDF (Print)',
  PDF_WEB:   'PDF (Web)',
  EPUB:      'EPUB',
  HTML:      'HTML',
  JATS_XML:  'JATS XML',
}

function OutputDownload({ tenantSlug, outputId, format }: { tenantSlug: string; outputId: string; format: string }) {
  const [enabled, setEnabled] = useState(false)
  const urlQ = trpc.portal.outputDownloadUrl.useQuery({ tenantSlug, outputId }, { enabled })

  // Open URL when it arrives
  if (urlQ.data?.url && enabled) {
    window.open(urlQ.data.url, '_blank')
    setEnabled(false)
  }

  return (
    <button
      onClick={() => setEnabled(true)}
      disabled={urlQ.isLoading}
      className="flex items-center gap-1.5 rounded-lg border border-gray-200 px-3 py-1.5 text-sm text-gray-600 hover:border-brand-300 hover:text-brand-700 disabled:opacity-50"
    >
      {urlQ.isLoading ? <RefreshCw size={14} className="animate-spin" /> : <Download size={14} />}
      {FORMAT_LABEL[format] ?? format}
    </button>
  )
}

function formatSize(bytes: number) {
  return bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`
}

interface SupplementaryFile { id: string; filename: string; fileSizeBytes: number; figureLabel: string | null; caption: string | null }

function SupplementaryDownload({ tenantSlug, file }: { tenantSlug: string; file: SupplementaryFile }) {
  const utils = trpc.useUtils()
  const [state, setState] = useState<'idle' | 'loading' | 'failed'>('idle')

  async function download() {
    setState('loading')
    try {
      const { url } = await utils.portal.supplementaryDownloadUrl.fetch({ tenantSlug, assetId: file.id }, { staleTime: 0 })
      window.location.href = url
      setState('idle')
    } catch { setState('failed') }
  }

  return (
    <li className="flex items-start justify-between gap-4 rounded-lg border border-gray-200 px-4 py-3">
      <div className="min-w-0 text-sm">
        <p className="break-words font-medium text-gray-800">{file.figureLabel || file.filename}</p>
        {file.figureLabel && <p className="break-words text-xs text-gray-500">{file.filename}</p>}
        {file.caption && <p className="mt-0.5 text-xs text-gray-600">{file.caption}</p>}
        {state === 'failed' && <p className="mt-0.5 text-xs text-red-600">Could not download this file. Please try again.</p>}
      </div>
      <button
        onClick={download}
        disabled={state === 'loading'}
        aria-label={`Download ${file.filename}`}
        className="flex shrink-0 items-center gap-1.5 rounded-lg border border-gray-200 px-3 py-1.5 text-sm text-gray-600 hover:border-brand-300 hover:text-brand-700 disabled:opacity-50"
      >
        {state === 'loading' ? <RefreshCw size={14} className="animate-spin" /> : <Download size={14} />}
        {formatSize(file.fileSizeBytes)}
      </button>
    </li>
  )
}

export function ArticleView({ tenantSlug, doi }: { tenantSlug: string; doi: string }) {
  const articleQ = trpc.portal.article.useQuery({ tenantSlug, doi })

  if (articleQ.isLoading) return (
    <div className="flex justify-center py-32">
      <div className="h-6 w-6 animate-spin rounded-full border-2 border-brand-500 border-t-transparent" />
    </div>
  )

  if (articleQ.error || !articleQ.data) return (
    <div className="mx-auto max-w-2xl px-6 py-32 text-center">
      <FileText size={40} className="mx-auto mb-4 text-gray-300" />
      <p className="text-gray-500">Article not found.</p>
      <Link href={`/${tenantSlug}/articles`} className="mt-4 inline-block text-sm text-brand-600 hover:underline">
        ← Back to articles
      </Link>
    </div>
  )

  const art     = articleQ.data as any
  const outputs = (art.outputs as any[]) ?? []
  const supplementary = (art.supplementary as SupplementaryFile[]) ?? []
  const coAuthors = (art.coAuthors as any[]) ?? []

  return (
    <div className="mx-auto max-w-4xl px-6 py-10">
      {/* Breadcrumb */}
      <nav className="mb-6 text-sm text-gray-400">
        <Link href={`/${tenantSlug}`} className="hover:text-brand-600">{tenantSlug}</Link>
        <span className="mx-2">/</span>
        <Link href={`/${tenantSlug}/articles`} className="hover:text-brand-600">Articles</Link>
        <span className="mx-2">/</span>
        <span className="truncate text-gray-600">{art.title.slice(0, 40)}{art.title.length > 40 ? '…' : ''}</span>
      </nav>

      <article>
        {/* Publication + issue badge */}
        {art.publication && (
          <div className="mb-4 flex flex-wrap items-center gap-2">
            {(art.issue?.coverId ?? art.publication.coverId) && (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={`/${tenantSlug}/image/${art.issue?.coverId ?? art.publication.coverId}`} alt=""
                className="mr-1 h-16 w-auto rounded border border-gray-200 object-contain" />
            )}
            <Link href={`/${tenantSlug}/articles?publicationId=${art.publication.id}`}
              className="text-sm font-medium text-brand-600 hover:underline">
              {art.publication.title}
            </Link>
            {art.issue && (
              <span className="text-sm text-gray-400">
                {issueLabel(art.issue, art.publishedAt)}
              </span>
            )}
            {art.publication.issn && (
              <span className="text-xs text-gray-400">ISSN {art.publication.issn}</span>
            )}
          </div>
        )}

        {/* Corrections, expressions of concern and retractions: newest first,
            above the title so no reader misses them. */}
        {art.notices.length > 0 && (
          <div className="mb-5 space-y-3">
            {art.notices.map((n: { id: string; type: string; title: string; body: string; publishedAt: string }) => (
              <div key={n.id} id={`notice-${n.id}`} role="note" className={`rounded-lg border px-4 py-3 ${
                n.type === 'RETRACTION' ? 'border-red-300 bg-red-50 text-red-900'
                  : n.type === 'EXPRESSION_OF_CONCERN' ? 'border-amber-300 bg-amber-50 text-amber-900'
                  : 'border-blue-200 bg-blue-50 text-blue-900'}`}>
                <p className="text-xs font-semibold uppercase tracking-wide">
                  {n.type === 'RETRACTION' ? 'Retracted' : n.type === 'EXPRESSION_OF_CONCERN' ? 'Expression of concern' : 'Correction'}
                  {' · '}{formatLongDate(n.publishedAt)}
                </p>
                <p className="mt-1 text-sm font-medium">{n.title}</p>
                <p className="mt-1 whitespace-pre-line text-sm">{n.body}</p>
              </div>
            ))}
          </div>
        )}

        <h1 className="text-3xl font-bold leading-tight text-gray-900">
          {art.notices.some((n: { type: string }) => n.type === 'RETRACTION') && <span className="text-red-700">Retracted: </span>}
          {art.title}
        </h1>

        {/* Authors */}
        <div className="mt-4">
          <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm text-gray-700">
            <span>
              {art.author.firstName} {art.author.lastName}
              {art.author.affiliation && <span className="text-gray-400"> ({art.author.affiliation})</span>}
              {/* Validate here too, not just on input — this is read-only
                  display of whatever is already in the database, and a
                  stored "1234" (accepted before input validation existed)
                  must not render as a broken orcid.org/1234 link. */}
              {art.author.orcid && isValidOrcid(art.author.orcid) && (
                <a href={`https://orcid.org/${art.author.orcid}`} target="_blank" rel="noopener noreferrer"
                  className="ml-1 text-xs text-green-600 hover:underline">ORCID</a>
              )}
            </span>
            {coAuthors.map((co: any, i: number) => (
              <span key={i}>
                {co.name}
                {co.affiliation && <span className="text-gray-400"> ({co.affiliation})</span>}
                {co.orcid && isValidOrcid(co.orcid) && (
                  <a href={`https://orcid.org/${co.orcid}`} target="_blank" rel="noopener noreferrer"
                    className="ml-1 text-xs text-green-600 hover:underline">ORCID</a>
                )}
              </span>
            ))}
          </div>
        </div>

        {/* Published date + DOI */}
        <div className="mt-3 flex flex-wrap gap-4 text-xs text-gray-400">
          {art.publishedAt && (
            <span>Published {formatLongDate(art.publishedAt)}</span>
          )}
          {art.doi && (
            <a href={`https://doi.org/${art.doi}`} target="_blank" rel="noopener noreferrer"
              className="flex items-center gap-1 hover:text-brand-600">
              <ExternalLink size={11} />
              {art.doi}
            </a>
          )}
        </div>

        {/* Keywords */}
        {(art.keywords as string[])?.length > 0 && (
          <div className="mt-4 flex flex-wrap gap-1.5">
            {(art.keywords as string[]).map((k: string) => (
              <span key={k} className="rounded-full bg-gray-100 px-2.5 py-0.5 text-xs text-gray-600">{k}</span>
            ))}
          </div>
        )}

        {/* Abstract */}
        {art.abstract && (
          <section className="mt-8">
            <h2 className="mb-2 text-sm font-semibold uppercase tracking-wide text-gray-500">Abstract</h2>
            <div className="rounded-xl border border-gray-100 bg-gray-50 p-5 text-sm leading-relaxed text-gray-700">
              {art.abstract}
            </div>
          </section>
        )}

        {/* Downloads */}
        {outputs.length > 0 && (
          <section className="mt-8">
            <h2 className="mb-3 text-sm font-semibold uppercase tracking-wide text-gray-500">Download</h2>
            <div className="flex flex-wrap gap-2">
              {outputs.map((out: any) => (
                <OutputDownload
                  key={out.id}
                  tenantSlug={tenantSlug}
                  outputId={out.id}
                  format={out.format}
                />
              ))}
            </div>
          </section>
        )}

        {supplementary.length > 0 && (
          <section className="mt-8">
            <h2 className="mb-3 text-sm font-semibold uppercase tracking-wide text-gray-500">Supplementary material</h2>
            <ul className="space-y-2">
              {supplementary.map(f => <SupplementaryDownload key={f.id} tenantSlug={tenantSlug} file={f} />)}
            </ul>
          </section>
        )}

        {/* Licence & copyright */}
        {(art.licence || art.copyright) && (
          <section className="mt-8 border-t border-gray-100 pt-5 text-xs text-gray-500">
            {art.copyright && <p>{art.copyright}.</p>}
            {art.licence && (
              <p className="mt-1">
                {art.licence.url
                  ? <>Published under the{' '}
                      <a href={art.licence.url} target="_blank" rel="license noopener noreferrer" className="text-brand-600 hover:underline">
                        {art.licence.label}
                      </a>{' '}licence.</>
                  : <>{art.licence.label}.</>}
              </p>
            )}
          </section>
        )}
      </article>

      <div className="mt-12">
        <AlertSignup tenantSlug={tenantSlug} journals={[art.publication]} />
      </div>

      <div className="mt-12 pt-6 border-t border-gray-100">
        <Link href={`/${tenantSlug}/articles`} className="text-sm text-brand-600 hover:underline">
          ← Back to articles
        </Link>
      </div>
    </div>
  )
}
