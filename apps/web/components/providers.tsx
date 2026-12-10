'use client'
import { useEffect, useState } from 'react'
import { MutationCache, QueryCache, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { httpBatchLink, TRPCClientError } from '@trpc/client'
import { createTRPCReact } from '@trpc/react-query'
import type { AppRouter } from '../lib/trpc-types'
import { clearLegacyTokens } from '@/lib/auth'

export const trpc = createTRPCReact<AppRouter>()

export function Providers({ children }: { children: React.ReactNode }) {
  useEffect(clearLegacyTokens, [])

  const [qc] = useState(() => new QueryClient({
    queryCache: new QueryCache({
      // Signed out elsewhere, or the session ran out: check, and the
      // dashboard sends the user to sign in (hooks/useAuth.ts).
      onError: (error) => {
        if (error instanceof TRPCClientError && error.data?.httpStatus === 401)
          void qc.invalidateQueries({ queryKey: ['auth-session'] })
      },
    }),
    // Any saved change makes what's cached out of date, so the next page the
    // user opens loads fresh data instead of what it showed up to a minute
    // ago. Pages refetch what's on screen themselves ('none' = not now).
    mutationCache: new MutationCache({
      onSuccess: () => { void qc.invalidateQueries({ refetchType: 'none' }) },
    }),
    defaultOptions: {
      queries: {
        staleTime: 60_000,
        // Don't refetch every query whenever the browser window regains
        // focus — it made pages visibly "reload" on each window switch.
        refetchOnWindowFocus: false,
        retry: (failureCount, error) => {
          // Don't retry on auth errors (401) or access-denied errors (403) —
          // retrying either just re-runs the exact same rejection, so a
          // forbidden page sat retrying for ~13s (2 retries with the
          // default exponential backoff) before finally showing an error.
          if (error instanceof TRPCClientError
            && (error.data?.httpStatus === 401 || error.data?.httpStatus === 403)) return false
          return failureCount < 2
        },
      },
    },
  }))

  const [tc] = useState(() =>
    trpc.createClient({
      links: [httpBatchLink({
        // Our own server, which adds the access token (app/api/trpc).
        url: '/api/trpc',
        // Leave room for the cookies within Node's 16 KB header limit.
        maxURLLength: 6000,
      })],
    })
  )

  return (
    <trpc.Provider client={tc} queryClient={qc}>
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    </trpc.Provider>
  )
}
