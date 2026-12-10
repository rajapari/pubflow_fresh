'use client'

// Where the links in alert emails lead: confirm, or unsubscribe.
import { trpc } from '@/components/providers'

export default function AlertsPage({ searchParams }: { searchParams: { token?: string; action?: string } }) {
  const token = String(searchParams.token ?? '')
  const leaving = searchParams.action === 'unsubscribe'
  const confirmM = trpc.alerts.confirm.useMutation()
  const leaveM = trpc.alerts.unsubscribe.useMutation()
  const m = leaving ? leaveM : confirmM
  const valid = /^[a-f0-9]{64}$/.test(token)

  return (
    <div className="mx-auto max-w-lg px-6 py-24 text-center">
      <h1 className="text-2xl font-semibold text-gray-900">{leaving ? 'Stop article alerts' : 'Confirm article alerts'}</h1>
      {!valid ? (
        <p className="mt-4 text-gray-600">This link isn&apos;t complete. Copy all of it from the email.</p>
      ) : m.isSuccess ? (
        <p role="status" className="mt-4 text-gray-600">
          {leaving ? 'Done. You won’t get any more of these emails.' : `Done. You’ll get new articles from ${confirmM.data?.journal} by email.`}
        </p>
      ) : (
        <>
          <p className="mt-4 text-gray-600">{leaving ? 'You won’t be emailed about new articles in this journal.' : 'We’ll email you when new articles come out.'}</p>
          <button onClick={() => m.mutate({ token })} disabled={m.isPending}
            className="mt-6 rounded-lg bg-brand-500 px-5 py-2.5 text-sm font-medium text-white hover:bg-brand-600 disabled:opacity-50">
            {leaving ? 'Stop the emails' : 'Confirm'}
          </button>
          {m.error && <p role="alert" className="mt-4 text-sm text-red-600">{m.error.message}</p>}
        </>
      )}
    </div>
  )
}
