'use client'

// Email wording for a journal or a publisher (L5). Every email starts from
// the built-in wording; a journal uses its own, else its publisher's, else
// the organisation's, else the built-in one. The preview uses the same
// renderer as the worker, with sample values.
import React, { useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import {
  EMAIL_STAGES, renderEmailTemplate, exampleValues, validateEmailTemplate,
  type EmailTemplateDef, type EmailTemplateKey,
} from '@pubflow/types'
import { trpc } from '@/lib/trpc-client'
import { Button } from '@/components/ui/Form'
import { useConfirm } from '@/components/ui/ConfirmDialog'
import { type Level, type PanelScope, levelOf, levelPhrase, levelsFor, listInput, mostSpecific, scopeInput } from '@/components/ui/production-scope'

type Custom = { id: string; key: string; subject: string; body: string; publisherId: string | null; publicationId: string | null }
type Editing = { key: EmailTemplateKey; level: Level; subject: string; body: string }

export function EmailTemplatesPanel({ scope, canEdit }: { scope: PanelScope; canEdit: boolean }) {
  const listQ = trpc.emailTemplate.list.useQuery(listInput(scope), { enabled: canEdit })
  const saveM = trpc.emailTemplate.save.useMutation()
  const resetM = trpc.emailTemplate.reset.useMutation()
  const { confirm, ConfirmDialog } = useConfirm()
  const [editing, setEditing] = useState<Editing | null>(null)
  const bodyRef = useRef<HTMLTextAreaElement>(null)
  const levels = levelsFor(scope)

  const templates = (listQ.data?.templates ?? []) as EmailTemplateDef[]
  const custom = (listQ.data?.custom ?? []) as Custom[]
  const forKey = (key: string) => custom.filter(c => c.key === key)
  const defOf = (key: EmailTemplateKey) => templates.find(t => t.key === key)!

  /** The wording that applies at a level: that level's own, else the next one up, else built-in. */
  const wordingAt = (key: EmailTemplateKey, level: Level) => {
    const order: Level[] = ['journal', 'publisher', 'organisation']
    const rows = forKey(key).filter(c => order.indexOf(levelOf(c)) >= order.indexOf(level))
    const row = mostSpecific(rows)
    const def = defOf(key)
    return row ? { subject: row.subject, body: row.body } : { subject: def.subject, body: def.body }
  }
  const ownAt = (key: string, level: Level) => forKey(key).find(c => levelOf(c) === level)

  const open = (key: EmailTemplateKey) => {
    const level = levels[0]!.level
    setEditing({ key, level, ...wordingAt(key, level) })
  }

  const preview = useMemo(() => {
    if (!editing) return null
    return renderEmailTemplate(editing.subject, editing.body, exampleValues(editing.key))
  }, [editing])
  const problems = editing ? validateEmailTemplate(editing.key, editing.subject, editing.body) : []

  const insert = (name: string) => {
    if (!editing) return
    const el = bodyRef.current
    const token = `{{${name}}}`
    const at = el?.selectionStart ?? editing.body.length
    const body = editing.body.slice(0, at) + token + editing.body.slice(el?.selectionEnd ?? at)
    setEditing({ ...editing, body })
    requestAnimationFrame(() => { el?.focus(); el?.setSelectionRange(at + token.length, at + token.length) })
  }

  const save = async () => {
    if (!editing || problems.length) return
    try {
      await saveM.mutateAsync({ ...scopeInput(scope, editing.level), key: editing.key, subject: editing.subject, body: editing.body })
      toast.success(`Saved for ${levelPhrase(editing.level, scope)}`)
      setEditing(null)
      listQ.refetch()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not save')
    }
  }

  const reset = async (key: EmailTemplateKey, level: Level) => {
    if (!(await confirm({
      title: 'Go back to the standard wording?',
      message: `The wording saved for ${levelPhrase(level, scope)} will be removed. The email will use the wording from the level above, or the built-in one.`,
      confirmLabel: 'Remove my wording',
      danger: true,
    }))) return
    try {
      await resetM.mutateAsync({ ...scopeInput(scope, level), key })
      toast.success('Back to the standard wording')
      setEditing(null)
      listQ.refetch()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not reset')
    }
  }

  if (!canEdit) return null

  return (
    <div className="p-5 space-y-4">
      {ConfirmDialog}
      <div>
        <h3 className="text-sm font-semibold text-gray-900">Emails</h3>
        <p className="mt-0.5 text-xs text-gray-500">
          The emails PubFlow sends at each stage. Change the wording for {levelPhrase(levels[0]!.level, scope)} or more widely; anything you don&apos;t change uses the standard wording.
        </p>
      </div>

      {listQ.isLoading && <p className="text-sm text-gray-500">Loading…</p>}
      {listQ.error && <p className="text-sm text-red-600">{listQ.error.message}</p>}

      {EMAIL_STAGES.map(stage => {
        const inStage = templates.filter(t => t.stage === stage)
        if (!inStage.length) return null
        return (
          <section key={stage}>
            <h4 className="mb-1 text-xs font-semibold uppercase tracking-wider text-gray-400">{stage}</h4>
            <ul className="divide-y divide-gray-100 rounded-lg border border-gray-200">
              {inStage.map(t => {
                const rows = forKey(t.key)
                const applies = mostSpecific(rows)
                return (
                  <li key={t.key} className="flex items-center justify-between gap-3 px-4 py-2.5 text-sm">
                    <div className="min-w-0">
                      <p className="font-medium text-gray-900">{t.label}</p>
                      <p className="text-xs text-gray-500">
                        To: {t.recipients} · {applies ? `custom wording for ${levelPhrase(levelOf(applies), scope)}` : 'standard wording'}
                      </p>
                    </div>
                    <button onClick={() => open(t.key)} className="shrink-0 text-xs font-medium text-brand-600 hover:underline">Edit</button>
                  </li>
                )
              })}
            </ul>
          </section>
        )
      })}

      {editing && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" role="dialog" aria-modal="true" aria-label={`Edit email: ${defOf(editing.key).label}`}>
          <div className="flex max-h-[92vh] w-full max-w-5xl flex-col overflow-hidden rounded-xl bg-white shadow-xl">
            <div className="border-b border-gray-200 px-5 py-3">
              <h3 className="text-base font-semibold text-gray-900">{defOf(editing.key).label}</h3>
              <p className="text-xs text-gray-500">To: {defOf(editing.key).recipients}</p>
            </div>
            <div className="grid flex-1 gap-5 overflow-y-auto p-5 md:grid-cols-2">
              <div className="space-y-3">
                <label className="block text-xs font-medium text-gray-700">
                  Applies to
                  <select value={editing.level}
                    onChange={e => { const level = e.target.value as Level; setEditing({ ...editing, level, ...wordingAt(editing.key, level) }) }}
                    className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm font-normal focus:outline-none focus:ring-2 focus:ring-brand-500">
                    {levels.map(l => <option key={l.level} value={l.level}>{l.label}</option>)}
                  </select>
                </label>
                <label className="block text-xs font-medium text-gray-700">
                  Subject
                  <input value={editing.subject} maxLength={250} onChange={e => setEditing({ ...editing, subject: e.target.value })}
                    className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm font-normal focus:outline-none focus:ring-2 focus:ring-brand-500" />
                </label>
                <label className="block text-xs font-medium text-gray-700">
                  Message
                  <textarea ref={bodyRef} value={editing.body} rows={14} maxLength={10000}
                    onChange={e => setEditing({ ...editing, body: e.target.value })}
                    className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2 font-mono text-xs font-normal focus:outline-none focus:ring-2 focus:ring-brand-500" />
                </label>
                <p className="text-xs text-gray-500">
                  A blank line starts a new paragraph. <code># </code> at the start makes a heading, <code>**text**</code> is bold,
                  <code> [text](&#123;&#123;link&#125;&#125;)</code> is a link. A paragraph with an empty value is left out.
                </p>
                <div>
                  <p className="text-xs font-medium text-gray-700">Values you can use (click to insert)</p>
                  <ul className="mt-1 space-y-0.5">
                    {[...defOf(editing.key).variables, ...(defOf(editing.key).lists ?? [])].map(x => (
                      <li key={x.name} className="text-xs">
                        <button type="button" onClick={() => insert(x.name)} className="font-mono text-brand-600 hover:underline">{`{{${x.name}}}`}</button>
                        <span className="text-gray-500"> {x.description}{defOf(editing.key).lists?.some(l => l.name === x.name) ? ' (a list: on a line of its own)' : ''}</span>
                      </li>
                    ))}
                  </ul>
                </div>
                {problems.length > 0 && (
                  <ul className="rounded-lg bg-red-50 px-3 py-2 text-xs text-red-700">
                    {problems.map(p => <li key={p}>{p}</li>)}
                  </ul>
                )}
              </div>
              <div className="space-y-2">
                <p className="text-xs font-medium text-gray-700">Preview with sample values</p>
                <p className="rounded-lg border border-gray-200 bg-gray-50 px-3 py-2 text-sm"><span className="text-gray-500">Subject: </span>{preview?.subject}</p>
                {/* sandbox="" : the preview can't run scripts or navigate. */}
                <iframe title="Email preview" sandbox="" srcDoc={`<!DOCTYPE html><html><body style="font-family:sans-serif;font-size:14px;color:#111">${preview?.html ?? ''}</body></html>`}
                  className="h-96 w-full rounded-lg border border-gray-200 bg-white" />
              </div>
            </div>
            <div className="flex items-center justify-between gap-3 border-t border-gray-200 px-5 py-3">
              <div>
                {ownAt(editing.key, editing.level) && (
                  <button onClick={() => reset(editing.key, editing.level)} className="text-xs text-gray-500 hover:text-red-600">
                    Remove the wording saved for {levelPhrase(editing.level, scope)}
                  </button>
                )}
              </div>
              <div className="flex gap-2">
                <Button variant="secondary" onClick={() => setEditing(null)}>Cancel</Button>
                <Button onClick={save} disabled={problems.length > 0} loading={saveM.isPending}>Save for {levelPhrase(editing.level, scope)}</Button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
