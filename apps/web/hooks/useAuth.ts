'use client'
import { useCallback } from 'react'
import { useQuery } from '@tanstack/react-query'
import { toast } from 'sonner'
import { trpc } from '@/lib/trpc-client'

export interface AuthUser {
  id: string; email: string; firstName?: string
  lastName?: string; role: string; tenantId: string
  // Set for a vendor organisation's staff (outsourced production).
  vendorId?: string | null
}

export const SESSION_QUERY_KEY = ['auth-session']

async function fetchSession(): Promise<boolean> {
  const res = await fetch('/api/auth/session', { signal: AbortSignal.timeout(15_000) })
  if (!res.ok) throw new Error('Could not check the session')
  return (await res.json() as { authed: boolean }).authed
}

export function useAuth() {
  // React Query shares one check between every component that asks.
  const sessionQ = useQuery({
    queryKey: SESSION_QUERY_KEY,
    queryFn: fetchSession,
    staleTime: 5 * 60_000,
    retry: 1,
  })
  const ready  = !sessionQ.isPending
  const authed = sessionQ.data === true

  const logout = useCallback(async () => {
    try {
      const res = await fetch('/api/auth/logout', { method: 'POST' })
      if (!res.ok) throw new Error()
      window.location.assign((await res.json() as { url: string }).url)
    } catch {
      toast.error('Could not sign out. Please try again.')
    }
  }, [])

  // The database is the only source of truth for role and profile: a role
  // change there never touches the Keycloak token.
  const meQuery = trpc.user.me.useQuery(undefined, {
    enabled: authed,
    staleTime: 60_000,
  })

  const user: AuthUser | null = meQuery.data
    ? {
        id:        meQuery.data.id,
        email:     meQuery.data.email,
        firstName: meQuery.data.firstName ?? undefined,
        lastName:  meQuery.data.lastName ?? undefined,
        role:      meQuery.data.role,
        tenantId:  meQuery.data.tenantId,
        vendorId:  meQuery.data.vendorId,
      }
    : null

  return { ready, authed, user, logout }
}
