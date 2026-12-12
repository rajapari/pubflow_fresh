'use client'

// Tools (X2) for one journal, one publisher or the whole organisation:
// every tool with its manifest — what it reads, its version, languages and
// cost — switched on or off here. The most specific setting wins; without
// one, a tool is on.
import React from 'react'
import { toast } from 'sonner'
import { TOOL_INPUT_LABELS, type ToolInput } from '@pubflow/types'
import { trpc } from '@/lib/trpc-client'
import { labelFor } from '@/lib/utils'
import { levelPhrase, listInput, scopeInput, type Level, type PanelScope } from './production-scope'

export type ToolsScope = PanelScope | { kind: 'organisation' }

const here = (scope: ToolsScope): Level => (scope.kind === 'journal' ? 'journal' : scope.kind === 'publisher' ? 'publisher' : 'organisation')
const input = (scope: ToolsScope) => (scope.kind === 'organisation' ? {} : listInput(scope))
const writeInput = (scope: ToolsScope) => (scope.kind === 'organisation' ? {} : scopeInput(scope, here(scope)))
const phrase = (l: Level, scope: ToolsScope) => (scope.kind === 'organisation' ? (l === 'organisation' ? 'every journal' : l) : levelPhrase(l, scope))

function cost(c: { amount: number; currency: string; basis: string } | null): string {
  if (!c) return 'Free'
  return `about ${c.amount.toFixed(2)} ${c.currency} per ${c.basis}`
}

export function ToolsPanel({ scope, canEdit }: { scope: ToolsScope; canEdit: boolean }) {
  const utils = trpc.useUtils()
  const listQ = trpc.tool.list.useQuery(input(scope), { enabled: canEdit })
  const setM = trpc.tool.setEnabled.useMutation()
  const resetM = trpc.tool.reset.useMutation()
  const level = here(scope)

  const change = async (key: string, enabled: boolean | null) => {
    try {
      if (enabled === null) await resetM.mutateAsync({ ...writeInput(scope), key })
      else await setM.mutateAsync({ ...writeInput(scope), key, enabled })
      await utils.tool.list.invalidate()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not change the tool')
    }
  }

  if (!canEdit) return null
  const tools = listQ.data ?? []
  const stages = [...new Set(tools.map(t => t.manifest.stage))]

  return (
    <div className="p-5">
      <h3 className="text-sm font-semibold text-gray-900">Tools</h3>
      <p className="mt-0.5 text-xs text-gray-500">
        Tools prepare suggestions and reports; people decide. Switch a tool off for {phrase(level, scope)}; a setting for a single journal wins over a wider one.
      </p>
      {listQ.error && <p className="mt-3 text-sm text-red-600">{listQ.error.message}</p>}
      {listQ.isLoading && <p className="mt-3 text-sm text-gray-500">Loading…</p>}
      <div className="mt-4 space-y-5">
        {stages.map(stage => (
          <div key={stage}>
            <p className="text-xs font-medium uppercase tracking-wide text-gray-500">When an article reaches {labelFor(stage)}</p>
            <ul className="mt-2 divide-y divide-gray-100 rounded-lg border border-gray-200">
              {tools.filter(t => t.manifest.stage === stage).map(t => {
                const m = t.manifest
                const id = `tool-${m.key}`
                return (
                  <li key={m.key} className="flex flex-wrap items-start gap-3 px-4 py-3">
                    <input id={id} type="checkbox" className="mt-1" checked={t.enabled && t.active} disabled={!t.active || setM.isPending || resetM.isPending}
                      onChange={e => change(m.key, e.target.checked)} />
                    <label htmlFor={id} className="min-w-0 flex-1 cursor-pointer">
                      <span className="text-sm font-medium text-gray-900">{m.name}</span>
                      <span className="ml-2 text-xs text-gray-500">{m.vendor} · v{m.version}</span>
                      {m.usesAi && <span className="ml-2 rounded bg-purple-50 px-1.5 py-0.5 text-[11px] font-medium text-purple-700">AI</span>}
                      {t.external && <span className="ml-2 rounded bg-blue-50 px-1.5 py-0.5 text-[11px] font-medium text-blue-700">Third-party</span>}
                      {!t.active && <span className="ml-2 rounded bg-gray-100 px-1.5 py-0.5 text-[11px] font-medium text-gray-600">Paused by an admin</span>}
                      {m.description && <span className="mt-0.5 block text-xs text-gray-600">{m.description}</span>}
                      <span className="mt-0.5 block text-xs text-gray-500">
                        Reads: {m.inputs.map(i => TOOL_INPUT_LABELS[i as ToolInput] ?? i).join(', ').toLowerCase()} ·
                        {' '}Languages: {m.languages.includes('*') ? 'any' : m.languages.join(', ')} ·
                        {' '}{cost(m.costPerRun)}
                      </span>
                    </label>
                    <span className="text-xs text-gray-500">
                      {t.setAt === level
                        ? <>Set here · <button type="button" className="text-brand-600 hover:underline" onClick={() => change(m.key, null)}>Use the wider setting</button></>
                        : t.setAt ? `Set for ${phrase(t.setAt, scope)}` : 'On by default'}
                    </span>
                  </li>
                )
              })}
            </ul>
          </div>
        ))}
      </div>
    </div>
  )
}
