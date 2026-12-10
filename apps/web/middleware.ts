import { NextResponse } from 'next/server'
import type { NextRequest } from 'next/server'
import { SESSION_COOKIE, REFRESH_COOKIE } from '@/lib/auth-cookies'

export function middleware(req: NextRequest) {
  const { pathname } = req.nextUrl

  if (!pathname.startsWith('/dashboard')) {
    return NextResponse.next()
  }

  // Only whether there is a session to try; the API checks it. The refresh
  // cookie alone will do, since it can renew an expired session.
  if (!req.cookies.has(SESSION_COOKIE) && !req.cookies.has(REFRESH_COOKIE)) {
    const loginUrl = req.nextUrl.clone()
    loginUrl.pathname = '/login'
    loginUrl.searchParams.set('redirect', pathname)
    return NextResponse.redirect(loginUrl)
  }

  return NextResponse.next()
}

export const config = {
  matcher: ['/dashboard/:path*'],
}
