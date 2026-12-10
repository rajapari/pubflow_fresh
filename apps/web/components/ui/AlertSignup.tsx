'use client'

// "Email me new articles": public sign-up for a journal's article alerts.
import { useState } from 'react'
import { trpc } from '@/components/providers'

export function AlertSignup({ tenantSlug, journals }: { tenantSlug: string; journals: { id: string; title: string }[] }) {
  const [publicationId, setPublicationId] = useState('')
  const [email, setEmail] = useState('')
  const [frequency, setFrequency] = useState<'DAILY' | 'WEEKLY'>('WEEKLY')
  const subscribeM = trpc.alerts.subscribe.useMutation()
  if (!journals.length) return null

  const input = 'rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-brand-500'
  return (
    <section className="rounded-xl border border-gray-200 bg-gray-50 p-5">
      <h2 className="text-sm font-semibold text-gray-900">Get new articles by email</h2>
      {subscribeM.isSuccess ? (
        <p role="status" className="mt-2 text-sm text-gray-700">
          Check your inbox: if you aren&apos;t already signed up, there is an email with a link to confirm.
        </p>
      ) : (
        <form className="mt-3 flex flex-wrap items-center gap-2"
          onSubmit={e => { e.preventDefault(); subscribeM.mutate({ tenantSlug, publicationId: publicationId || journals[0]!.id, email, frequency }) }}>
          {journals.length > 1 && (
            <select aria-label="Journal" value={publicationId || journals[0]!.id} onChange={e => setPublicationId(e.target.value)} className={`${input} max-w-xs`}>
              {journals.map(j => <option key={j.id} value={j.id}>{j.title}</option>)}
            </select>
          )}
          <input type="email" required maxLength={254} aria-label="Email address" placeholder="Email address" value={email}
            onChange={e => setEmail(e.target.value)} className={`${input} min-w-[14rem] flex-1`} />
          <select aria-label="How often" value={frequency} onChange={e => setFrequency(e.target.value as 'DAILY' | 'WEEKLY')} className={input}>
            <option value="WEEKLY">Weekly</option>
            <option value="DAILY">Daily</option>
          </select>
          <button type="submit" disabled={subscribeM.isPending}
            className="rounded-lg bg-brand-500 px-4 py-2 text-sm font-medium text-white hover:bg-brand-600 disabled:opacity-50">
            Sign up
          </button>
        </form>
      )}
      {subscribeM.error && <p role="alert" className="mt-2 text-sm text-red-600">{subscribeM.error.message}</p>}
    </section>
  )
}
