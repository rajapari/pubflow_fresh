'use client'

// Finance / APC office: invoice state per accepted article, waivers,
// institutional (read-and-publish) agreements and each journal's APC.
import { useState } from 'react'
import { toast } from 'sonner'
import { trpc } from '@/lib/trpc-client'
import { StatusBadge } from '@/components/ui/StatusBadge'
import { Button } from '@/components/ui/Form'
import { usePrompt, useConfirm } from '@/components/ui/ConfirmDialog'
import { formatDate } from '@/lib/utils'

const money = (cents: number | null | undefined, currency = 'usd') =>
  cents == null ? '—' : new Intl.NumberFormat(undefined, { style: 'currency', currency: currency.toUpperCase() }).format(cents / 100)
const input = 'w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-brand-500'

function Invoices() {
  const q = trpc.finance.invoices.useQuery({})
  const waiveM = trpc.finance.waive.useMutation()
  const unwaiveM = trpc.finance.unwaive.useMutation()
  const { prompt, PromptDialog } = usePrompt()
  const { confirm, ConfirmDialog } = useConfirm()

  async function waive(id: string, title: string) {
    const reason = await prompt({ title: 'Waive the APC?', message: title, label: 'Reason (kept on record)', confirmLabel: 'Waive APC' })
    if (reason === null) return
    try { await waiveM.mutateAsync({ submissionId: id, reason: reason.trim() }); toast.success('APC waived'); void q.refetch() }
    catch (e) { toast.error(e instanceof Error ? e.message : 'Could not waive') }
  }
  async function unwaive(id: string) {
    if (!(await confirm({ title: 'Remove the waiver?', message: 'The article will be invoiced normally.', confirmLabel: 'Remove waiver' }))) return
    try {
      const r = await unwaiveM.mutateAsync({ submissionId: id })
      toast.success(r.invoiceQueued ? 'Waiver removed; invoice queued' : 'Waiver removed'); void q.refetch()
    } catch (e) { toast.error(e instanceof Error ? e.message : 'Could not remove the waiver') }
  }

  // Loosely typed: the Json report columns make the inferred row type too deep for tsc.
  const rows = (q.data ?? []) as any[]
  return (
    <div className="rounded-xl border border-gray-200 bg-white overflow-hidden">
      {PromptDialog}{ConfirmDialog}
      <div className="px-5 py-3 border-b border-gray-100"><h2 className="text-sm font-semibold text-gray-800">Article processing charges</h2></div>
      {q.isLoading ? <p className="py-10 text-center text-sm text-gray-400">Loading…</p>
        : rows.length === 0 ? <p className="py-10 text-center text-sm text-gray-400">No accepted articles yet.</p> : (
        <table className="w-full text-sm">
          <thead className="bg-gray-50 border-b border-gray-100">
            <tr>{['Article', 'Author', 'Journal APC', 'Invoice', ''].map(h => (
              <th key={h} className="px-4 py-2.5 text-left text-xs font-medium uppercase tracking-wide text-gray-500">{h}</th>
            ))}</tr>
          </thead>
          <tbody className="divide-y divide-gray-50">
            {rows.map(r => {
              const rep = (r.apcReport ?? null) as any
              return (
                <tr key={r.id}>
                  <td className="px-4 py-2.5 max-w-xs">
                    <p className="truncate font-medium text-gray-900">{r.title}</p>
                    <div className="mt-0.5"><StatusBadge status={r.status} /></div>
                  </td>
                  <td className="px-4 py-2.5 text-xs text-gray-600">
                    {r.author.firstName} {r.author.lastName}<br /><span className="text-gray-400">{r.author.email}</span>
                  </td>
                  <td className="px-4 py-2.5 text-xs text-gray-600">
                    {r.publication.title}<br />{money(r.publication.apcAmountCents, r.publication.apcCurrency)}
                  </td>
                  <td className="px-4 py-2.5 text-xs text-gray-600">
                    {rep?.status ?? (r.apcWaivedAt ? 'waived' : 'not yet')}
                    {rep?.amountCents != null && <> · {money(rep.amountCents, rep.currency ?? r.publication.apcCurrency)}</>}
                    {rep?.agreementName && <p className="text-gray-400">{rep.discountPercent}% via {rep.agreementName}</p>}
                    {r.apcWaivedAt && (
                      <p className="text-gray-400">
                        Waived {formatDate(r.apcWaivedAt)}{r.apcWaivedBy ? ` by ${r.apcWaivedBy.firstName ?? ''} ${r.apcWaivedBy.lastName ?? ''}` : ''}: {r.apcWaiverReason}
                      </p>
                    )}
                  </td>
                  <td className="px-4 py-2.5 text-right">
                    {r.apcWaivedAt
                      ? <Button size="sm" variant="secondary" onClick={() => unwaive(r.id)}>Remove waiver</Button>
                      : !['invoiced', 'paid', 'payment_failed'].includes(rep?.status) &&
                        <Button size="sm" variant="secondary" onClick={() => waive(r.id, r.title)}>Waive</Button>}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      )}
    </div>
  )
}

const EMPTY = { id: '', name: '', domains: '', discount: '100', validFrom: '', validUntil: '', active: true, notes: '', journals: [] as string[] }

function Agreements({ journals }: { journals: { id: string; title: string }[] }) {
  const q = trpc.finance.agreements.useQuery()
  const createM = trpc.finance.createAgreement.useMutation()
  const updateM = trpc.finance.updateAgreement.useMutation()
  const deleteM = trpc.finance.deleteAgreement.useMutation()
  const { confirm, ConfirmDialog } = useConfirm()
  const [form, setForm] = useState<typeof EMPTY | null>(null)

  async function save(e: React.FormEvent) {
    e.preventDefault()
    if (!form) return
    const data = {
      name: form.name.trim(),
      emailDomains: form.domains.split(/[\s,]+/).map(d => d.trim()).filter(Boolean),
      discountPercent: Number(form.discount),
      validFrom: form.validFrom ? new Date(form.validFrom) : null,
      validUntil: form.validUntil ? new Date(form.validUntil) : null,
      active: form.active,
      notes: form.notes.trim() || null,
      publicationIds: form.journals,
    }
    try {
      if (form.id) await updateM.mutateAsync({ id: form.id, ...data })
      else await createM.mutateAsync(data)
      toast.success('Agreement saved'); setForm(null); void q.refetch()
    } catch (err) { toast.error(err instanceof Error ? err.message : 'Could not save the agreement') }
  }

  async function remove(id: string, name: string) {
    if (!(await confirm({ title: 'Delete agreement', message: `Delete ${name}? Invoices already sent are not changed.`, confirmLabel: 'Delete', danger: true }))) return
    try { await deleteM.mutateAsync({ id }); toast.success('Agreement deleted'); void q.refetch() }
    catch (err) { toast.error(err instanceof Error ? err.message : 'Could not delete') }
  }

  const day = (d: string | Date | null) => (d ? new Date(d).toISOString().slice(0, 10) : '')
  return (
    <div className="rounded-xl border border-gray-200 bg-white overflow-hidden">
      {ConfirmDialog}
      <div className="flex items-center justify-between px-5 py-3 border-b border-gray-100">
        <h2 className="text-sm font-semibold text-gray-800">Institutional agreements</h2>
        <Button size="sm" variant="secondary" onClick={() => setForm({ ...EMPTY })}>New agreement</Button>
      </div>
      <p className="px-5 pt-3 text-xs text-gray-500">
        Authors whose email is at one of the domains (or a subdomain) get the discount when the invoice is raised. 100% means the APC is covered.
      </p>
      <ul className="divide-y divide-gray-50">
        {(q.data ?? []).map(a => (
          <li key={a.id} className="flex items-start justify-between gap-3 px-5 py-3 text-sm">
            <div>
              <p className="font-medium text-gray-900">{a.name} <span className="text-xs font-normal text-gray-500">· {a.discountPercent}% off{a.active ? '' : ' · inactive'}</span></p>
              <p className="text-xs text-gray-500">{a.emailDomains.join(', ')}</p>
              <p className="text-xs text-gray-400">
                {a.publications.length ? a.publications.map(p => p.title).join(', ') : 'All journals'}
                {(a.validFrom || a.validUntil) && ` · ${day(a.validFrom) || '…'} to ${day(a.validUntil) || '…'}`}
              </p>
            </div>
            <div className="flex shrink-0 gap-2">
              <Button size="sm" variant="secondary" onClick={() => setForm({
                id: a.id, name: a.name, domains: a.emailDomains.join(', '), discount: String(a.discountPercent),
                validFrom: day(a.validFrom), validUntil: day(a.validUntil), active: a.active, notes: a.notes ?? '',
                journals: a.publications.map(p => p.id),
              })}>Edit</Button>
              <Button size="sm" variant="secondary" onClick={() => remove(a.id, a.name)}>Delete</Button>
            </div>
          </li>
        ))}
      </ul>
      {form && (
        <form onSubmit={save} className="space-y-3 border-t border-gray-100 bg-gray-50 p-5">
          <div className="grid grid-cols-3 gap-3">
            <div className="col-span-2">
              <label className="block text-xs font-medium text-gray-700 mb-1">Name</label>
              <input required value={form.name} onChange={e => setForm({ ...form, name: e.target.value })} className={input} />
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-700 mb-1">Discount %</label>
              <input required type="number" min={1} max={100} value={form.discount} onChange={e => setForm({ ...form, discount: e.target.value })} className={input} />
            </div>
          </div>
          <div>
            <label className="block text-xs font-medium text-gray-700 mb-1">Email domains (comma separated)</label>
            <input required value={form.domains} onChange={e => setForm({ ...form, domains: e.target.value })} placeholder="uni.edu, hospital.org" className={input} />
          </div>
          <div className="grid grid-cols-3 gap-3">
            <div>
              <label className="block text-xs font-medium text-gray-700 mb-1">Valid from</label>
              <input type="date" value={form.validFrom} onChange={e => setForm({ ...form, validFrom: e.target.value })} className={input} />
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-700 mb-1">Valid until</label>
              <input type="date" value={form.validUntil} onChange={e => setForm({ ...form, validUntil: e.target.value })} className={input} />
            </div>
            <label className="flex items-end gap-2 pb-2 text-sm text-gray-700">
              <input type="checkbox" checked={form.active} onChange={e => setForm({ ...form, active: e.target.checked })} /> Active
            </label>
          </div>
          <div>
            <p className="block text-xs font-medium text-gray-700 mb-1">Journals (none ticked = all journals)</p>
            <div className="grid grid-cols-2 gap-1 max-h-40 overflow-y-auto">
              {journals.map(j => (
                <label key={j.id} className="flex items-center gap-2 text-xs text-gray-700">
                  <input type="checkbox" checked={form.journals.includes(j.id)}
                    onChange={e => setForm({ ...form, journals: e.target.checked ? [...form.journals, j.id] : form.journals.filter(x => x !== j.id) })} />
                  {j.title}
                </label>
              ))}
            </div>
          </div>
          <div>
            <label className="block text-xs font-medium text-gray-700 mb-1">Notes</label>
            <textarea rows={2} value={form.notes} onChange={e => setForm({ ...form, notes: e.target.value })} className={input} />
          </div>
          <div className="flex gap-2">
            <Button type="submit" loading={createM.isPending || updateM.isPending}>Save agreement</Button>
            <Button type="button" variant="secondary" onClick={() => setForm(null)}>Cancel</Button>
          </div>
        </form>
      )}
    </div>
  )
}

function JournalApc({ j, onSaved }: { j: { id: string; title: string; apcAmountCents: number | null; apcCurrency: string }; onSaved: () => void }) {
  const [amount, setAmount] = useState(j.apcAmountCents == null ? '' : String(j.apcAmountCents / 100))
  const [currency, setCurrency] = useState(j.apcCurrency)
  const saveM = trpc.finance.setJournalApc.useMutation()
  async function save() {
    try {
      await saveM.mutateAsync({ publicationId: j.id, amount: amount === '' ? null : Number(amount), currency })
      toast.success('APC saved'); onSaved()
    } catch (e) { toast.error(e instanceof Error ? e.message : 'Could not save') }
  }
  return (
    <tr>
      <td className="px-5 py-2 text-gray-800">{j.title}</td>
      <td className="px-5 py-2">
        <div className="flex items-center justify-end gap-2">
          <input type="number" min={0} step="0.01" value={amount} onChange={e => setAmount(e.target.value)} placeholder="No APC"
            aria-label={`APC for ${j.title}`} className="w-28 rounded border border-gray-200 px-2 py-1 text-xs" />
          <input value={currency} maxLength={3} onChange={e => setCurrency(e.target.value.toLowerCase())}
            aria-label="Currency" className="w-14 rounded border border-gray-200 px-2 py-1 text-xs uppercase" />
          <Button size="sm" variant="secondary" onClick={save} loading={saveM.isPending}>Save</Button>
        </div>
      </td>
    </tr>
  )
}

export default function FinancePage() {
  const journalsQ = trpc.finance.journals.useQuery()
  const journals = journalsQ.data ?? []
  return (
    <div className="space-y-6 max-w-6xl">
      <div>
        <h1 className="text-2xl font-semibold text-gray-900">Finance</h1>
        <p className="mt-1 text-sm text-gray-500">APC invoices, waivers, institutional agreements and journal prices.</p>
      </div>
      <Invoices />
      <Agreements journals={journals} />
      <div className="rounded-xl border border-gray-200 bg-white overflow-hidden">
        <div className="px-5 py-3 border-b border-gray-100"><h2 className="text-sm font-semibold text-gray-800">Journal APCs</h2></div>
        <table className="w-full text-sm">
          <tbody className="divide-y divide-gray-50">
            {journals.map(j => <JournalApc key={j.id} j={j} onSaved={() => { void journalsQ.refetch() }} />)}
          </tbody>
        </table>
      </div>
    </div>
  )
}
