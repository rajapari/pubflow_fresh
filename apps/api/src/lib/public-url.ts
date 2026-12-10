/** Public page of a published article. A DOI's "/" stays a real path
 *  separator: the page is a catch-all route that joins the parts again. */
export function articleUrl(appUrl: string, tenantSlug: string, article: { id: string; doi?: string | null }): string {
  const path = article.doi ? article.doi.split('/').map(encodeURIComponent).join('/') : article.id
  return `${appUrl.replace(/\/+$/, '')}/${encodeURIComponent(tenantSlug)}/articles/${path}`
}
