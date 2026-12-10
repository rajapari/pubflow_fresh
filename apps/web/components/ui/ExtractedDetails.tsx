'use client'

// What the metadata bot read in the uploaded manuscript, next to what the
// author typed. Nothing is filled in until the author asks for it.
import React from 'react'
import { toast } from 'sonner'
import { trpc } from '@/lib/trpc-client'
import { Button } from '@/components/ui/Form'

interface Found { name: string; affiliation?: string; email?: string; orcid?: string }
interface Report {
  status?: string; queuedAt?: string
  title?: string; abstract?: string; keywords?: string[]; authors?: Found[]
  ethicsStatement?: string; trialRegistrationNumber?: string; fundingStatement?: string
  coiStatement?: string; dataAvailabilityStatement?: string
}

const STATEMENTS = [
  ['ethicsStatement', 'Ethics statement'], ['trialRegistrationNumber', 'Trial registration'],
  ['fundingStatement', 'Funding'], ['coiStatement', 'Conflict of interest'],
  ['dataAvailabilityStatement', 'Data availability'],
] as const
export type StatementField = typeof STATEMENTS[number][0]

const same = (a: unknown, b: unknown) =>
  String(a ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '') === String(b ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')

function Row({ label, value, current, busy, onUse }: {
  label: string; value: string; current?: string; busy: boolean; onUse: () => void
}) {
  return (
    <li className="flex items-start justify-between gap-4 py-3">
      <div className="min-w-0">
        <p className="text-xs font-semibold text-gray-700">{label}{current ? <span className="ml-1 font-normal text-gray-400">(differs from yours)</span> : null}</p>
        <p className="mt-0.5 line-clamp-3 whitespace-pre-line text-sm text-gray-600">{value}</p>
      </div>
      <Button size="sm" variant="secondary" loading={busy} onClick={onUse}>{current ? 'Replace mine' : 'Use this'}</Button>
    </li>
  )
}

function AuthorRow({ found, busy, onAdd }: { found: Found; busy: boolean; onAdd: (email: string) => void }) {
  const [email, setEmail] = React.useState(found.email ?? '')
  return (
    <li className="flex flex-wrap items-center justify-between gap-3 py-3">
      <div className="min-w-0">
        <p className="text-sm font-medium text-gray-800">{found.name}</p>
        <p className="text-xs text-gray-500">{[found.affiliation, found.orcid].filter(Boolean).join(' · ')}</p>
      </div>
      <div className="flex items-center gap-2">
        <input
          type="email" value={email} onChange={e => setEmail(e.target.value)} placeholder="Email" aria-label={`Email of ${found.name}`}
          className="w-56 rounded-lg border border-gray-300 px-2 py-1.5 text-sm"
        />
        <Button size="sm" variant="secondary" loading={busy} disabled={!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)} onClick={() => onAdd(email.trim())}>
          Add as co-author
        </Button>
      </div>
    </li>
  )
}

export function ExtractedDetails({ sub, onUseStatement }: {
  sub: any
  /** Where the page has its own unsaved statement form, fill that in instead of saving. */
  onUseStatement?: (field: StatementField, value: string) => void
}) {
  const utils = trpc.useUtils()
  const draftM = trpc.submission.updateDraft.useMutation()
  const complianceM = trpc.submission.updateCompliance.useMutation()
  const [busy, setBusy] = React.useState<string | null>(null)
  const [hidden, setHidden] = React.useState(false)
  const [used, setUsed] = React.useState<string[]>([])

  const r = (sub?.extractedMetadata ?? null) as Report | null
  const pending = r?.status === 'pending' && Date.now() - Date.parse(r.queuedAt ?? '') < 120_000
  // Check back until the bot has read the file, but not for ever.
  trpc.submission.byId.useQuery({ id: sub?.id ?? '' }, { enabled: !!sub?.id && pending, refetchInterval: pending ? 3000 : false })

  async function apply(key: string, save: () => Promise<unknown>) {
    setBusy(key)
    try {
      await save()
      await utils.submission.byId.invalidate({ id: sub.id })
      toast.success('Added to your submission')
    } catch (e) { toast.error(e instanceof Error ? e.message : 'Could not save') }
    finally { setBusy(null) }
  }

  if (!sub || sub.status !== 'DRAFT' || hidden) return null
  if (pending) return <p className="rounded-xl border border-gray-200 bg-white p-5 text-sm text-gray-500">Reading the details in your manuscript…</p>
  if (r?.status !== 'done') return null

  const keywords = r.keywords?.join(', ')
  const coAuthors = (Array.isArray(sub.coAuthors) ? sub.coAuthors : []) as Found[]
  const mine = [sub.author?.firstName, sub.author?.lastName].filter(Boolean).join(' ')
  const newAuthors = (r.authors ?? []).filter(a =>
    !same(a.name, mine) && !(a.email && same(a.email, sub.author?.email)) && !coAuthors.some(c => same(c.name, a.name) || (a.email && same(c.email, a.email))))
  const statements = STATEMENTS.filter(([f]) => r[f] && !same(r[f], sub[f]) && !used.includes(f))

  const rows = [
    r.title && !same(r.title, sub.title) && (
      <Row key="title" label="Title" value={r.title} current={sub.title} busy={busy === 'title'}
        onUse={() => apply('title', () => draftM.mutateAsync({ id: sub.id, title: r.title }))} />),
    r.abstract && !same(r.abstract, sub.abstract) && (
      <Row key="abstract" label="Abstract" value={r.abstract} current={sub.abstract} busy={busy === 'abstract'}
        onUse={() => apply('abstract', () => draftM.mutateAsync({ id: sub.id, abstract: r.abstract }))} />),
    keywords && !same(keywords, sub.keywords?.join(', ')) && (
      <Row key="keywords" label="Keywords" value={keywords} current={sub.keywords?.join(', ')} busy={busy === 'keywords'}
        onUse={() => apply('keywords', () => draftM.mutateAsync({ id: sub.id, keywords: r.keywords }))} />),
    ...newAuthors.map(a => (
      <AuthorRow key={`author-${a.name}`} found={a} busy={busy === a.name}
        onAdd={email => apply(a.name, () => draftM.mutateAsync({
          id: sub.id, coAuthors: [...coAuthors, { name: a.name, email, affiliation: a.affiliation, orcid: a.orcid }] as any,
        }))} />)),
    ...statements.map(([field, label]) => (
      <Row key={field} label={label} value={r[field]!} current={sub[field] ?? undefined} busy={busy === field}
        onUse={() => {
          if (onUseStatement) { onUseStatement(field, r[field]!); setUsed(u => [...u, field]) }
          else void apply(field, () => complianceM.mutateAsync({ id: sub.id, [field]: r[field] }))
        }} />)),
  ].filter(Boolean)
  if (!rows.length) return null

  return (
    <section className="rounded-xl border border-blue-200 bg-blue-50/40 p-5" aria-label="Details found in your manuscript">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 className="text-sm font-semibold text-gray-900">Found in your manuscript</h2>
          <p className="mt-0.5 text-xs text-gray-500">Read automatically, so please check each one. Nothing changes until you choose it.</p>
        </div>
        <button onClick={() => setHidden(true)} className="text-xs font-medium text-gray-500 hover:text-gray-700">Dismiss</button>
      </div>
      <ul className="mt-2 divide-y divide-blue-100">{rows}</ul>
    </section>
  )
}
