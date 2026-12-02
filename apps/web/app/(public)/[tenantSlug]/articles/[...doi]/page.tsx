import type { Metadata } from 'next'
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

export async function generateMetadata(
  { params }: { params: { tenantSlug: string; doi: string[] } },
): Promise<Metadata> {
  const doi = params.doi.join('/')
  const art = await fetchArticle(params.tenantSlug, doi)
  if (!art) return { title: 'Article' }

  const authorNames = [
    `${art.author?.lastName ?? ''}, ${art.author?.firstName ?? ''}`.trim(),
    ...((art.coAuthors as Array<{ name?: string }>) ?? []).map((c) => c.name),
  ].filter((n): n is string => Boolean(n) && n !== ',')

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
      ...(art.doi ? { citation_doi: art.doi } : {}),
      ...(art.abstract ? { citation_abstract: art.abstract } : {}),
      ...((art.keywords as string[])?.length > 0 ? { citation_keywords: art.keywords } : {}),
    },
  }
}

export default function ArticlePage({ params }: { params: { tenantSlug: string; doi: string[] } }) {
  return <ArticleView tenantSlug={params.tenantSlug} doi={params.doi.join('/')} />
}
