'use client'

// Outside services (X3): for each service PubFlow talks to, which
// implementation this organisation uses — live, the provider's test system,
// a local mock, or off — what is still missing to go further, and how the
// last 30 days of calls went. Modes are switched on the server, by
// environment variable, so going live is configuration rather than code.
import React from 'react'
import { isAuditViewer } from '@pubflow/types'
import { trpc } from '@/lib/trpc-client'
import { useAuth } from '@/hooks/useAuth'
import { MODE_STYLE } from '@/components/ui/IntegrationCalls'

export default function IntegrationsPage() {
  const { user } = useAuth()
  const canView = !!user && isAuditViewer(user.role)
  const q = trpc.integration.services.useQuery(undefined, { enabled: canView })

  if (user && !canView) {
    return <p className="py-8 text-sm text-gray-500">Outside services are for organisation admins and the editor-in-chief.</p>
  }

  return (
    <div className="max-w-6xl space-y-5">
      <div>
        <h1 className="text-2xl font-semibold text-gray-900">Outside services</h1>
        <p className="mt-1 max-w-3xl text-sm text-gray-500">
          Each service runs in one of four modes. <strong>Live</strong> is the real service. <strong>Test system</strong> is the provider&apos;s own sandbox, where nothing is really registered, printed or charged. <strong>Mock</strong> is a local stand-in that never leaves PubFlow. <strong>Off</strong> means nothing is sent.
          The server administrator sets the mode, per service or for this organisation only.
        </p>
      </div>

      {q.error && <p className="text-sm text-red-600">{q.error.message}</p>}

      <div className="overflow-x-auto rounded-xl border border-gray-200 bg-white">
        <table className="w-full text-left text-sm">
          <thead className="border-b border-gray-200 bg-gray-50 text-xs uppercase tracking-wide text-gray-500">
            <tr>
              <th className="px-4 py-2.5 font-medium">Service</th>
              <th className="px-4 py-2.5 font-medium">Mode now</th>
              <th className="px-4 py-2.5 font-medium">Set-up</th>
              <th className="px-4 py-2.5 font-medium">Last 30 days</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {(q.data ?? []).map(s => {
              const m = MODE_STYLE[s.mode] ?? MODE_STYLE['off']!
              const notYet = !s.built.includes('live')
              return (
                <tr key={s.key}>
                  <td className="px-4 py-2.5">
                    <p className="font-medium text-gray-900">{s.name}</p>
                    <p className="text-xs text-gray-500">Used by {s.usedBy.join(', ')}</p>
                  </td>
                  <td className="px-4 py-2.5">
                    <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${m.cls}`}>{m.label}</span>
                  </td>
                  <td className="max-w-[24rem] px-4 py-2.5 text-xs text-gray-600">
                    {notYet
                      ? <>Only the mock exists so far; the real connection is built with {s.pending ?? 'a later item'}.</>
                      : s.viaSettings
                        ? 'Set up in this organisation’s settings.'
                        : s.missing.length
                          ? <>Needs <span className="font-mono">{s.missing.join(', ')}</span> on the server.</>
                          : 'Set up on the server.'}
                    {s.blocked && <p className="mt-1 text-amber-700">{s.blocked}</p>}
                  </td>
                  <td className="whitespace-nowrap px-4 py-2.5 text-xs text-gray-600">
                    {s.last30.succeeded + s.last30.failed + s.last30.pending === 0 ? <span className="text-gray-400">No calls</span> : (
                      <>
                        {s.last30.succeeded} succeeded
                        {s.last30.failed > 0 && <span className="text-red-700"> · {s.last30.failed} failed</span>}
                        {s.last30.pending > 0 && <> · {s.last30.pending} in progress</>}
                      </>
                    )}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
      {q.isLoading && <p className="text-sm text-gray-500">Loading…</p>}

      <div className="rounded-xl border border-gray-200 bg-gray-50 p-4 text-xs text-gray-600">
        <p className="font-medium text-gray-800">For the server administrator</p>
        <p className="mt-1">
          Set <span className="font-mono">ADAPTER_&lt;SERVICE&gt;=live|sandbox|mock|off</span> for everyone, or <span className="font-mono">ADAPTER_&lt;SERVICE&gt;_&lt;ORGANISATION&gt;</span> for one organisation (a canary first), e.g. <span className="font-mono">ADAPTER_CROSSREF=live</span>.
          <span className="font-mono"> ADAPTER_DEFAULT</span> sets every service at once. Without any setting, a service with keys uses its test system and one without keys uses the mock (off on a live site).
        </p>
      </div>
    </div>
  )
}
