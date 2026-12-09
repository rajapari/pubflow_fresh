'use client'

// Copyediting style profiles for one journal: which style manual the
// copyedit bot checks against, the reference (CSL) style, and in-house
// rules passed to the AI copyeditor. A journal uses its own default
// profile, else the organisation-wide default, else plain in-house style.
import React, { useState } from 'react'
import { toast } from 'sonner'
import { trpc } from '@/lib/trpc-client'
import { Button } from '@/components/ui/Form'
import { useConfirm } from '@/components/ui/ConfirmDialog'

// Mirrors apps/worker/src/lib/style-manuals.ts (label + default CSL style).
export const STYLE_MANUALS = [
  { value: 'INHOUSE',   label: 'In-house style',              csl: 'apa' },
  { value: 'APA7',      label: 'APA 7th edition',             csl: 'apa' },
  { value: 'CHICAGO17', label: 'Chicago 17th edition',        csl: 'chicago-author-date' },
  { value: 'AMA11',     label: 'AMA 11th edition',            csl: 'american-medical-association' },
  { value: 'MLA9',      label: 'MLA 9th edition',             csl: 'modern-language-association' },
  { value: 'VANCOUVER', label: 'Vancouver (ICMJE)',           csl: 'vancouver' },
  { value: 'IEEE',      label: 'IEEE',                        csl: 'ieee' },
  { value: 'CSE',       label: 'CSE (Council of Science Editors)', csl: 'council-of-science-editors' },
  { value: 'HARVARD',   label: 'Harvard (Cite Them Right)',   csl: 'harvard-cite-them-right' },
] as const
type Manual = typeof STYLE_MANUALS[number]['value']

const CSL_STYLES = [
  { value: 'apa',                          label: 'APA' },
  { value: 'chicago-author-date',          label: 'Chicago (author-date)' },
  { value: 'chicago-note-bibliography',    label: 'Chicago (notes & bibliography)' },
  { value: 'american-medical-association', label: 'AMA' },
  { value: 'modern-language-association',  label: 'MLA' },
  { value: 'vancouver',                    label: 'Vancouver' },
  { value: 'ieee',                         label: 'IEEE' },
  { value: 'council-of-science-editors',   label: 'CSE' },
  { value: 'harvard-cite-them-right',      label: 'Harvard (Cite Them Right)' },
  { value: 'nature',                       label: 'Nature' },
]

const manualLabel = (m: string) => STYLE_MANUALS.find(s => s.value === m)?.label ?? m
const cslLabel = (c: string) => CSL_STYLES.find(s => s.value === c)?.label ?? c

type Profile = {
  id: string; name: string; manual: string; cslStyle: string; houseRules: string[]
  isDefault: boolean; publicationId: string | null
}

type Form = {
  id?: string; name: string; manual: Manual; cslStyle: string; rules: string
  allJournals: boolean; isDefault: boolean
}

const EMPTY: Form = { name: '', manual: 'APA7', cslStyle: 'apa', rules: '', allJournals: false, isDefault: true }

export function StyleProfilesPanel({ publicationId, canEdit }: { publicationId: string; canEdit: boolean }) {
  const listQ   = trpc.styleProfile.list.useQuery({ publicationId })
  const createM = trpc.styleProfile.create.useMutation()
  const updateM = trpc.styleProfile.update.useMutation()
  const deleteM = trpc.styleProfile.delete.useMutation()
  const { confirm, ConfirmDialog } = useConfirm()
  const [form, setForm] = useState<Form | null>(null)

  const profiles = (listQ.data ?? []) as Profile[]
  // Same resolution as the copyedit bot: journal default, then org default.
  const inUse = profiles.find(p => p.isDefault && p.publicationId === publicationId)
    ?? profiles.find(p => p.isDefault && p.publicationId === null)

  const rulesOf = (text: string) => text.split('\n').map(r => r.trim()).filter(Boolean)

  const save = async () => {
    if (!form) return
    const houseRules = rulesOf(form.rules)
    const short = houseRules.find(r => r.length < 3)
    if (form.name.trim().length < 2) { toast.error('Give the profile a name (at least 2 characters).'); return }
    if (short) { toast.error(`House rule "${short}" is too short.`); return }
    if (houseRules.some(r => r.length > 500)) { toast.error('Each house rule must be 500 characters or fewer.'); return }
    if (houseRules.length > 50) { toast.error('Up to 50 house rules per profile.'); return }
    try {
      if (form.id) {
        await updateM.mutateAsync({
          id: form.id, name: form.name.trim(), manual: form.manual, cslStyle: form.cslStyle,
          houseRules, isDefault: form.isDefault,
        })
      } else {
        await createM.mutateAsync({
          name: form.name.trim(), manual: form.manual, cslStyle: form.cslStyle, houseRules,
          isDefault: form.isDefault, publicationId: form.allJournals ? undefined : publicationId,
        })
      }
      toast.success('Style profile saved')
      setForm(null)
      listQ.refetch()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not save the style profile')
    }
  }

  const makeDefault = async (p: Profile) => {
    try {
      await updateM.mutateAsync({ id: p.id, isDefault: true })
      toast.success(`"${p.name}" is now the default`)
      listQ.refetch()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not update the profile')
    }
  }

  const remove = async (p: Profile) => {
    if (!(await confirm({
      title: 'Delete style profile?',
      message: p.publicationId
        ? `"${p.name}" will be deleted.`
        : `"${p.name}" is shared by all journals. Deleting it affects every journal that relies on it.`,
      confirmLabel: 'Delete',
      danger: true,
    }))) return
    try {
      await deleteM.mutateAsync({ id: p.id })
      toast.success('Style profile deleted')
      listQ.refetch()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not delete the profile')
    }
  }

  return (
    <div className="p-5 space-y-4">
      {ConfirmDialog}
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 className="text-sm font-semibold text-gray-900">Copyediting style</h2>
          <p className="mt-0.5 text-xs text-gray-500">
            The style manual the copyedit bot checks manuscripts against when a copy editor is assigned, plus any
            house rules of your own.
          </p>
        </div>
        {canEdit && !form && (
          <Button variant="secondary" onClick={() => setForm({ ...EMPTY, isDefault: !inUse })}>New profile</Button>
        )}
      </div>

      <p className="rounded-lg bg-gray-50 px-3 py-2 text-sm text-gray-700">
        In use for this journal:{' '}
        {inUse
          ? <><strong>{inUse.name}</strong> ({manualLabel(inUse.manual)}{inUse.publicationId ? '' : ', shared by all journals'})</>
          : <><strong>In-house style</strong> (built-in default — no profile set up yet)</>}
      </p>

      {listQ.isLoading ? (
        <p className="text-sm text-gray-400">Loading…</p>
      ) : profiles.length > 0 && (
        <ul className="divide-y divide-gray-100 rounded-lg border border-gray-200">
          {profiles.map(p => (
            <li key={p.id} className="flex items-start justify-between gap-3 px-3 py-2.5 text-sm">
              <div className="min-w-0">
                <p className="font-medium text-gray-900">
                  {p.name}
                  {p.id === inUse?.id && <span className="ml-2 rounded-full bg-green-100 px-2 py-0.5 text-xs font-medium text-green-700">In use</span>}
                  {p.isDefault && p.id !== inUse?.id && <span className="ml-2 rounded-full bg-gray-100 px-2 py-0.5 text-xs text-gray-600">Default for all journals</span>}
                </p>
                <p className="text-xs text-gray-500">
                  {manualLabel(p.manual)} · references: {cslLabel(p.cslStyle)} · {p.publicationId ? 'this journal' : 'all journals'}
                  {p.houseRules.length > 0 && ` · ${p.houseRules.length} house rule${p.houseRules.length === 1 ? '' : 's'}`}
                </p>
              </div>
              {canEdit && (
                <div className="flex shrink-0 gap-3 text-xs">
                  {!p.isDefault && (
                    <button onClick={() => makeDefault(p)} className="text-brand-600 hover:underline">Make default</button>
                  )}
                  <button
                    onClick={() => setForm({
                      id: p.id, name: p.name, manual: p.manual as Manual, cslStyle: p.cslStyle,
                      rules: p.houseRules.join('\n'), allJournals: p.publicationId === null, isDefault: p.isDefault,
                    })}
                    className="text-gray-600 hover:underline"
                  >Edit</button>
                  <button onClick={() => remove(p)} className="text-red-600 hover:underline">Delete</button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}

      {form && (
        <div className="space-y-3 rounded-lg border border-brand-200 bg-brand-50/40 p-4">
          <h3 className="text-sm font-semibold text-gray-900">{form.id ? 'Edit style profile' : 'New style profile'}</h3>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="block text-xs font-medium text-gray-700">
              Name
              <input
                value={form.name} maxLength={100}
                onChange={e => setForm({ ...form, name: e.target.value })}
                placeholder="e.g. Journal house style (APA)"
                className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm font-normal focus:outline-none focus:ring-2 focus:ring-brand-500"
              />
            </label>
            <label className="block text-xs font-medium text-gray-700">
              Style manual
              <select
                value={form.manual}
                onChange={e => {
                  const m = STYLE_MANUALS.find(s => s.value === e.target.value)!
                  setForm({ ...form, manual: m.value, cslStyle: m.csl })
                }}
                className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm font-normal focus:outline-none focus:ring-2 focus:ring-brand-500"
              >
                {STYLE_MANUALS.map(m => <option key={m.value} value={m.value}>{m.label}</option>)}
              </select>
            </label>
            <label className="block text-xs font-medium text-gray-700">
              Reference style
              <select
                value={form.cslStyle}
                onChange={e => setForm({ ...form, cslStyle: e.target.value })}
                className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm font-normal focus:outline-none focus:ring-2 focus:ring-brand-500"
              >
                {CSL_STYLES.map(c => <option key={c.value} value={c.value}>{c.label}</option>)}
                {!CSL_STYLES.some(c => c.value === form.cslStyle) && <option value={form.cslStyle}>{form.cslStyle}</option>}
              </select>
            </label>
            {!form.id && (
              <fieldset className="text-xs font-medium text-gray-700">
                Applies to
                <div className="mt-2 flex gap-4 font-normal text-sm">
                  <label className="flex items-center gap-1.5">
                    <input type="radio" checked={!form.allJournals} onChange={() => setForm({ ...form, allJournals: false })} />
                    This journal
                  </label>
                  <label className="flex items-center gap-1.5">
                    <input type="radio" checked={form.allJournals} onChange={() => setForm({ ...form, allJournals: true })} />
                    All journals
                  </label>
                </div>
              </fieldset>
            )}
          </div>
          <label className="block text-xs font-medium text-gray-700">
            House rules <span className="font-normal text-gray-500">(one per line; these take priority over the manual)</span>
            <textarea
              value={form.rules} rows={5}
              onChange={e => setForm({ ...form, rules: e.target.value })}
              placeholder={'Use British spelling (-ise, colour, centre).\nWrite "per cent", not "%", in running text.\nNo serial (Oxford) comma.'}
              className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm font-normal focus:outline-none focus:ring-2 focus:ring-brand-500"
            />
          </label>
          <label className="flex items-center gap-2 text-sm text-gray-700">
            <input
              type="checkbox" checked={form.isDefault}
              onChange={e => setForm({ ...form, isDefault: e.target.checked })}
              className="h-4 w-4 rounded border-gray-300 text-brand-600 focus:ring-brand-500"
            />
            Default {form.allJournals ? 'for all journals' : 'for this journal'}
          </label>
          <div className="flex gap-2">
            <Button onClick={save} loading={createM.isPending || updateM.isPending}>Save profile</Button>
            <Button variant="secondary" onClick={() => setForm(null)}>Cancel</Button>
          </div>
        </div>
      )}
    </div>
  )
}
