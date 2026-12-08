import { NextResponse } from 'next/server'

// A stable, public URL for a published article's PDF, for the
// citation_pdf_url meta tag. The storage link itself is a presigned URL that
// expires within the hour, so Google Scholar can't be given that directly;
// this resolves a fresh one on every request. portal.outputDownloadUrl only
// serves completed outputs of PUBLISHED articles in this tenant.
export async function GET(
  _req: Request,
  { params }: { params: { tenantSlug: string; outputId: string } },
) {
  const apiUrl = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3001'
  const input = encodeURIComponent(JSON.stringify({ tenantSlug: params.tenantSlug, outputId: params.outputId }))
  try {
    const res = await fetch(`${apiUrl}/trpc/portal.outputDownloadUrl?input=${input}`, { cache: 'no-store' })
    if (!res.ok) return new NextResponse('Not found', { status: 404 })
    const json = await res.json() as { result?: { data?: { url?: string } } }
    const url = json.result?.data?.url
    return url ? NextResponse.redirect(url, 302) : new NextResponse('Not found', { status: 404 })
  } catch {
    return new NextResponse('Temporarily unavailable', { status: 503 })
  }
}
