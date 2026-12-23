'use client'

// Calls to outside services (X3) about one article or issue: Crossref
// deposits, similarity scans, print orders, archive deliveries, invoices —
// with the mode each ran in, so a mock or test-system call is never taken
// for a real one.
import React from 'react'
import { trpc } from '@/lib/trpc-client'

const STATUS: Record<string, { label: string; cls: string }> = {
  SUCCEEDED: { label: 'Succeeded', cls: 'bg-green-100 text-green-800' },
  FAILED:    { label: 'Failed',    cls: 'bg-red-100 text-red-800' },
  PENDING:   { label: 'In progress', cls: 'bg-gray-100 text-gray-700' },
  RETRYING:  { label: 'Retrying',  cls: 'bg-amber-100 text-amber-800' },
}

export const MODE_STYLE: Record<string, { label: string; cls: string }> = {
  live:    { label: 'Live',        cls: 'bg-green-50 text-green-700 ring-1 ring-green-200' },
  sandbox: { label: 'Test system', cls: 'bg-blue-50 text-blue-700 ring-1 ring-blue-200' },
  mock:    { label: 'Mock',        cls: 'bg-gray-50 text-gray-600 ring-1 ring-gray-200' },
  off:     { label: 'Off',         cls: 'bg-white text-gray-400 ring-1 ring-gray-200' },
}

/** "printJob" → "print job". */
const words = (s: string) => s.replace(/([A-Z])/g, ' $1').toLowerCase()

export function IntegrationCalls({ submissionId, issueId }: { submissionId?: string; issueId?: string }) {
  const input = submissionId ? { submissionId } : { issueId: issueId! }
  const q = trpc.integration.forSubject.useQuery(input, { enabled: Boolean(submissionId || issueId) })
  const calls = q.data ?? []
  if (q.isLoading || q.error || calls.length === 0) return null

  return (
    <div className="rounded-xl border border-gray-200 bg-white p-5">
      <h3 className="text-sm font-semibold text-gray-900">Outside services</h3>
      <p className="mt-0.5 text-xs text-gray-500">Every call to an outside service about this {submissionId ? 'article (and its issue)' : 'issue'}. Mock and test-system calls never reach the real service.</p>
      <ul className="mt-3 divide-y divide-gray-100">
        {calls.map(c => {
          const s = STATUS[c.status] ?? STATUS['PENDING']!
          const m = MODE_STYLE[c.mode] ?? MODE_STYLE['mock']!
          return (
            <li key={c.id} className="flex flex-wrap items-start gap-x-3 gap-y-1 py-2 text-sm">
              <span className="min-w-[12rem] font-medium text-gray-800">{c.serviceName}: {words(c.operation)}{c.subjectType === 'issue' && submissionId ? ' (issue)' : ''}</span>
              <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${m.cls}`}>{m.label}</span>
              <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${s.cls}`}>{s.label}{c.attempts > 1 ? ` after ${c.attempts} tries` : ''}</span>
              <span className="text-xs text-gray-500">{new Date(c.createdAt).toLocaleString()}</span>
              {c.externalRef && <span className="font-mono text-xs text-gray-500" title="The service's reference">{c.externalRef}</span>}
              {c.error && <p className="w-full text-xs text-red-700">{c.error}</p>}
              {(c.registered ?? []).map(a => (
                <p key={a.doi} className="w-full text-xs text-gray-600">
                  DOI {a.doi} → <a href={a.resourceUrl} target="_blank" rel="noopener noreferrer" className="text-brand-600 hover:underline break-all">{a.resourceUrl}</a>
                </p>
              ))}
            </li>
          )
        })}
      </ul>
    </div>
  )
}
