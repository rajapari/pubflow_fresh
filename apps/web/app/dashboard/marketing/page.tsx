'use client'

// Marketing: promotion kits of published articles (lay summary, social-post
// drafts, SEO tags) and the journals' public descriptions.
import { useState } from 'react'
import { toast } from 'sonner'
import { isForbidden, NoAccess } from '@/components/ui/NoAccess'
import { trpc } from '@/lib/trpc-client'
import { Button } from '@/components/ui/Form'

function copy(text: string) {
  void navigator.clipboard.writeText(text).then(() => toast.success('Copied'), () => toast.error('Could not copy'))
}

function PromoKit({ kit }: { kit: any }) {
  // Written by the worker's marketing processor: {status, ...SEO tags,
  // drafts: {laySummary, posts: {x, linkedin, bluesky, mastodon}, pressHeadline}}.
  const drafts = kit?.drafts
  if (!drafts) {
    return (
      <p className="text-xs text-gray-400">
        {kit?.status ? `Promotion kit: ${kit.status}${kit.reason ? ` (${kit.reason})` : ''}` : 'No promotion kit yet'}
      </p>
    )
  }
  const posts: [string, string][] = Object.entries(drafts.posts ?? {})
    .filter(([, v]) => typeof v === 'string') as [string, string][]
  // OBS-37: mock drafts are marked, and can't be copied out by mistake.
  const mock = !!kit?.mock
  return (
    <div className="space-y-2 text-sm">
      {mock && (
        <p className="rounded bg-amber-50 px-2 py-1 text-xs text-amber-800" role="note">
          Mock drafts: no AI was called (the AI service is set to mock). They aren&apos;t real posts, so they can&apos;t be copied.
        </p>
      )}
      {drafts.pressHeadline && <p className="font-medium text-gray-900">{drafts.pressHeadline}</p>}
      {drafts.laySummary && (
        <div>
          <div className="flex items-center justify-between">
            <p className="text-xs font-medium text-gray-500">Lay summary</p>
            {!mock && <button onClick={() => copy(drafts.laySummary)} className="text-xs text-brand-600 hover:underline">Copy</button>}
          </div>
          <p className="text-gray-700">{drafts.laySummary}</p>
        </div>
      )}
      {posts.map(([channel, text]) => (
        <div key={channel}>
          <div className="flex items-center justify-between">
            <p className="text-xs font-medium capitalize text-gray-500">{channel}</p>
            {!mock && <button onClick={() => copy(text)} className="text-xs text-brand-600 hover:underline">Copy</button>}
          </div>
          <p className="whitespace-pre-line text-gray-700">{text}</p>
        </div>
      ))}
    </div>
  )
}

function JournalDescription({ j, onSaved }: { j: { id: string; title: string; description: string | null }; onSaved: () => void }) {
  const [text, setText] = useState(j.description ?? '')
  const saveM = trpc.marketing.updateJournalDescription.useMutation()
  return (
    <div className="space-y-2 px-5 py-4">
      <p className="text-sm font-medium text-gray-900">{j.title}</p>
      <textarea rows={3} maxLength={5000} value={text} onChange={e => setText(e.target.value)}
        aria-label={`Description of ${j.title}`}
        className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-brand-500" />
      <Button size="sm" variant="secondary" loading={saveM.isPending} disabled={text === (j.description ?? '')}
        onClick={async () => {
          try { await saveM.mutateAsync({ publicationId: j.id, description: text }); toast.success('Description saved'); onSaved() }
          catch (e) { toast.error(e instanceof Error ? e.message : 'Could not save') }
        }}>Save description</Button>
    </div>
  )
}

// Declared rather than inferred: the promoKit Json column makes the inferred
// row type too deep for tsc (TS2589).
interface Article {
  id: string; title: string; doi: string | null; promoKit: unknown
  publication: { title: string }; author: { firstName: string | null; lastName: string | null }
}

export default function MarketingPage() {
  const articlesQ = trpc.marketing.published.useQuery({})
  const articles = (articlesQ.data ?? []) as unknown as Article[]
  const journalsQ = trpc.marketing.journals.useQuery()
  const [open, setOpen] = useState<string | null>(null)

  if (isForbidden(articlesQ.error)) return <NoAccess />

  return (
    <div className="space-y-6 max-w-5xl">
      <div>
        <h1 className="text-2xl font-semibold text-gray-900">Marketing</h1>
        <p className="mt-1 text-sm text-gray-500">Promotion kits for published articles, and the journal descriptions shown on the public portal.</p>
      </div>

      <div className="rounded-xl border border-gray-200 bg-white overflow-hidden">
        <div className="px-5 py-3 border-b border-gray-100"><h2 className="text-sm font-semibold text-gray-800">Published articles</h2></div>
        {articlesQ.isLoading ? <p className="py-10 text-center text-sm text-gray-400">Loading…</p>
          : !articles.length ? <p className="py-10 text-center text-sm text-gray-400">Nothing published yet.</p> : (
          <ul className="divide-y divide-gray-50">
            {articles.map(a => (
              <li key={a.id}>
                <button onClick={() => setOpen(open === a.id ? null : a.id)} className="w-full px-5 py-3 text-left hover:bg-gray-50">
                  <p className="text-sm font-medium text-gray-900">{a.title}</p>
                  <p className="text-xs text-gray-400">{a.publication.title}{a.doi ? ` · ${a.doi}` : ''} · {a.author.firstName} {a.author.lastName}</p>
                </button>
                {open === a.id && <div className="bg-gray-50 px-5 py-4"><PromoKit kit={a.promoKit} /></div>}
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="rounded-xl border border-gray-200 bg-white overflow-hidden">
        <div className="px-5 py-3 border-b border-gray-100"><h2 className="text-sm font-semibold text-gray-800">Journal descriptions</h2></div>
        <div className="divide-y divide-gray-50">
          {(journalsQ.data ?? []).map(j => <JournalDescription key={j.id} j={j} onSaved={() => { void journalsQ.refetch() }} />)}
        </div>
      </div>
    </div>
  )
}
