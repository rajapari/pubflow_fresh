import type { Metadata } from 'next'
import { headers } from 'next/headers'
import { ArticleView } from './ArticleView'

// Server component specifically so generateMetadata can run server-side —
// the page body itself is still fully client-rendered (ArticleView), since
// that's unrelated to why a crawler needs these tags. Google Scholar's
// crawler reads <head> from the initial HTML and does not execute JS, so
// citation_* tags emitted only by the client component would never be seen.
async function fetchArticle(tenantSlug: string, doi: string) {
  const apiUrl = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3001'
  const input = encodeURIComponent(JSON.stringify({ tenantSlug, doi }))
  try {
    const res = await fetch(`${apiUrl}/trpc/portal.article?input=${input}`, { next: { revalidate: 300 } })
    if (!res.ok) return null
    const json = await res.json()
    return json?.result?.data ?? null
  } catch {
    return null
  }
}

// Google Scholar wants citation_author as "Last, First".
function citationName(last?: string | null, first?: string | null): string | null {
  const l = (last ?? '').trim()
  const f = (first ?? '').trim()
  if (!l && !f) return null
  return l && f ? `${l}, ${f}` : l || f
}

// Co-authors are stored as one free-text name. Already "Last, First" → keep;
// otherwise treat the final word as the surname ("Ana María López" →
// "López, Ana María").
function citationNameFromFull(name?: string | null): string | null {
  const n = (name ?? '').trim().replace(/\s+/g, ' ')
  if (!n) return null
  if (n.includes(',')) return n
  const parts = n.split(' ')
  if (parts.length === 1) return n
  return citationName(parts[parts.length - 1], parts.slice(0, -1).join(' '))
}

// Absolute origin for citation_pdf_url, from the incoming request (so it's
// right behind a proxy) with APP_URL as the fallback.
function siteOrigin(): string {
  try {
    const h = headers()
    const host = h.get('x-forwarded-host') ?? h.get('host')
    if (host) {
      const proto = h.get('x-forwarded-proto') ?? (host.startsWith('localhost') || host.startsWith('127.0.0.1') ? 'http' : 'https')
      return `${proto.split(',')[0].trim()}://${host}`
    }
  } catch { /* outside a request */ }
  return (process.env.APP_URL ?? 'http://localhost:3000').replace(/\/$/, '')
}

export async function generateMetadata(
  { params }: { params: { tenantSlug: string; doi: string[] } },
): Promise<Metadata> {
  const doi = params.doi.join('/')
  const art = await fetchArticle(params.tenantSlug, doi)
  if (!art) return { title: 'Article' }

  const authorNames = [
    citationName(art.author?.lastName, art.author?.firstName),
    ...((art.coAuthors as Array<{ name?: string }>) ?? []).map((c) => citationNameFromFull(c.name)),
  ].filter((n): n is string => Boolean(n))

  // Newest finished PDF — via our own stable route, since the storage link
  // the API hands out is presigned and expires within the hour.
  const pdf = ((art.outputs as Array<{ id: string; format: string }>) ?? [])
    .find((o) => o.format === 'PDF_WEB' || o.format === 'PDF_PRINT')
  const origin = siteOrigin()
  const pdfUrl = pdf ? `${origin}/${encodeURIComponent(params.tenantSlug)}/pdf/${pdf.id}` : undefined

  return {
    title: art.title,
    description: art.abstract ? art.abstract.slice(0, 300) : undefined,
    // Next.js renders each array entry in `other` as its own repeated
    // <meta> tag — exactly the shape Google Scholar's citation_* indexer
    // expects for a multi-author citation_author list.
    other: {
      citation_title: art.title,
      ...(authorNames.length > 0 ? { citation_author: authorNames } : {}),
      ...(art.issue?.publishedAt
        ? { citation_publication_date: new Date(art.issue.publishedAt).toISOString().slice(0, 10) }
        : {}),
      ...(art.publication?.title ? { citation_journal_title: art.publication.title } : {}),
      ...(art.publication?.issn ? { citation_issn: art.publication.issn } : {}),
      ...(art.issue?.volume != null ? { citation_volume: String(art.issue.volume) } : {}),
      ...(art.issue?.number != null ? { citation_issue: String(art.issue.number) } : {}),
      ...(pdfUrl ? { citation_pdf_url: pdfUrl } : {}),
      ...(art.doi ? { citation_doi: art.doi } : {}),
      ...(art.abstract ? { citation_abstract: art.abstract } : {}),
      ...((art.keywords as string[])?.length > 0 ? { citation_keywords: art.keywords } : {}),
    },
  }
}

export default function ArticlePage({ params }: { params: { tenantSlug: string; doi: string[] } }) {
  return <ArticleView tenantSlug={params.tenantSlug} doi={params.doi.join('/')} />
}
