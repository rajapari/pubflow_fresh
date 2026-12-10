import { NextResponse, type NextRequest } from 'next/server'
import { readSession } from '@/lib/auth-server'

export const dynamic = 'force-dynamic'

/** Whether anyone is signed in. Never returns the token itself. */
export async function GET(req: NextRequest) {
  const session = await readSession(req)
  const res = NextResponse.json({ authed: !!session.token }, { headers: { 'Cache-Control': 'no-store' } })
  session.apply(res)
  return res
}
