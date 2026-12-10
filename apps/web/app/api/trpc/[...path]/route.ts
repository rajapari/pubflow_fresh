import { NextResponse, type NextRequest } from 'next/server'
import { isSameOrigin, readSession } from '@/lib/auth-server'

export const dynamic = 'force-dynamic'

// The browser talks to the API through here, so the access token stays in an
// HttpOnly cookie. API_INTERNAL_URL is the API's address from this server
// (inside the cluster); it defaults to the public one.
const API_URL = process.env.API_INTERNAL_URL ?? process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3001'

const failed = (status: number, message: string) =>
  NextResponse.json({ error: { message, code: -32603, data: { httpStatus: status } } }, { status })

async function forward(req: NextRequest, { params }: { params: { path: string[] } }) {
  // Cookies are sent automatically, so make sure it was our own page asking.
  if (req.method !== 'GET' && !isSameOrigin(req)) return failed(403, 'Forbidden')

  const session = await readSession(req)
  const headers = new Headers()
  const contentType = req.headers.get('content-type')
  if (contentType) headers.set('content-type', contentType)
  if (session.token) headers.set('authorization', `Bearer ${session.token}`)
  // The API limits requests per visitor, not per web server.
  for (const h of ['x-forwarded-for', 'user-agent']) {
    const v = req.headers.get(h)
    if (v) headers.set(h, v)
  }

  let upstream: Response
  try {
    upstream = await fetch(`${API_URL}/trpc/${params.path.map(encodeURIComponent).join('/')}${req.nextUrl.search}`, {
      method: req.method,
      headers,
      body: req.method === 'GET' ? undefined : await req.arrayBuffer(),
      cache: 'no-store',
      redirect: 'manual',
    })
  } catch {
    return failed(502, 'Could not reach the server. Please try again.')
  }

  const res = new NextResponse(await upstream.arrayBuffer(), {
    status: upstream.status,
    headers: { 'content-type': upstream.headers.get('content-type') ?? 'application/json', 'cache-control': 'no-store' },
  })
  session.apply(res)
  return res
}

export { forward as GET, forward as POST }
