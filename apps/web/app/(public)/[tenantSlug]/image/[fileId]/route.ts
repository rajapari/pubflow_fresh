import { NextResponse } from 'next/server'

// Stable public URL for a journal/issue logo or cover. Storage links are
// presigned and expire, so this resolves a fresh one per request.
// portal.imageUrl only serves LOGO and COVER files of this tenant.
export async function GET(
  _req: Request,
  { params }: { params: { tenantSlug: string; fileId: string } },
) {
  const apiUrl = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3001'
  const input = encodeURIComponent(JSON.stringify({ tenantSlug: params.tenantSlug, fileId: params.fileId }))
  try {
    const res = await fetch(`${apiUrl}/trpc/portal.imageUrl?input=${input}`, { cache: 'no-store' })
    if (!res.ok) return new NextResponse('Not found', { status: 404 })
    const json = await res.json() as { result?: { data?: { url?: string } } }
    const url = json.result?.data?.url
    return url ? NextResponse.redirect(url, 302) : new NextResponse('Not found', { status: 404 })
  } catch {
    return new NextResponse('Temporarily unavailable', { status: 503 })
  }
}
