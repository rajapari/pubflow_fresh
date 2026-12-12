'use client'

// Tools (X2): the organisation-wide on/off switches for every tool, and the
// third-party tools this organisation has registered. Registering a tool
// needs only its manifest and address: no change to PubFlow itself.
import React, { useState } from 'react'
import { toast } from 'sonner'
import { isAuditViewer, isSetupManager } from '@pubflow/types'
import { trpc } from '@/lib/trpc-client'
import { useAuth } from '@/hooks/useAuth'
import { Button } from '@/components/ui/Form'
import { useConfirm } from '@/components/ui/ConfirmDialog'
import { ToolsPanel } from '@/components/ui/ToolsPanel'

const EXAMPLE = JSON.stringify({
  key: 'acme-checker',
  name: 'Acme reference checker',
  description: 'Flags references that do not match their DOI.',
  version: '1.0.0',
  stage: 'SUBMITTED',
  inputs: ['metadata', 'manuscriptText'],
  outputs: ['suggestions', 'report'],
  languages: ['en'],
  scripts: ['Latn'],
  costPerRun: { amount: 0.1, currency: 'USD', basis: 'run' },
  usesAi: false,
  vendor: 'Acme Ltd',
}, null, 2)

function Registrations() {
  const utils = trpc.useUtils()
  const listQ = trpc.tool.registrations.useQuery()
  const registerM = trpc.tool.register.useMutation()
  const updateM = trpc.tool.update.useMutation()
  const rotateM = trpc.tool.rotateSecret.useMutation()
  const removeM = trpc.tool.remove.useMutation()
  const { confirm, ConfirmDialog } = useConfirm()
  const [manifest, setManifest] = useState(EXAMPLE)
  const [endpointUrl, setEndpointUrl] = useState('')
  const [secret, setSecret] = useState<{ key: string; secret: string } | null>(null)

  const refresh = () => Promise.all([utils.tool.registrations.invalidate(), utils.tool.list.invalidate()])
  const act = async (fn: () => Promise<unknown>, ok: string) => {
    try { await fn(); await refresh(); toast.success(ok) } catch (err) { toast.error(err instanceof Error ? err.message : 'Could not do that') }
  }

  const register = async (e: React.FormEvent) => {
    e.preventDefault()
    let parsed: unknown
    try { parsed = JSON.parse(manifest) } catch { toast.error('The manifest is not valid JSON'); return }
    try {
      const r = await registerM.mutateAsync({ manifest: parsed, endpointUrl })
      setSecret({ key: r.key, secret: r.secret })
      setEndpointUrl('')
      await refresh()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not register the tool')
    }
  }

  return (
    <div className="rounded-xl border border-gray-200 bg-white p-5">
      {ConfirmDialog}
      <h2 className="text-sm font-semibold text-gray-900">Third-party tools</h2>
      <p className="mt-0.5 max-w-3xl text-xs text-gray-500">
        A tool receives what its manifest asks for when an article reaches its stage, and answers with suggestions, a report and a confidence. An answer containing anything else, such as an edited file, is refused.
        Each request is signed: the tool checks <span className="font-mono">X-PubFlow-Signature</span>, an HMAC-SHA256 of <span className="font-mono">timestamp.body</span> with the tool&apos;s secret.
      </p>

      {secret && (
        <div className="mt-4 rounded-lg border border-amber-300 bg-amber-50 p-3 text-xs text-amber-900">
          <p className="font-medium">Secret for {secret.key}. Copy it into the tool now; it is not shown again.</p>
          <p className="mt-1 select-all break-all font-mono">{secret.secret}</p>
          <button type="button" className="mt-2 text-amber-900 underline" onClick={() => setSecret(null)}>I have copied it</button>
        </div>
      )}

      <ul className="mt-4 divide-y divide-gray-100">
        {(listQ.data ?? []).map(r => (
          <li key={r.id} className="flex flex-wrap items-center gap-3 py-2.5 text-sm">
            <span className="font-medium text-gray-900">{r.manifest?.name ?? r.key}</span>
            <span className="text-xs text-gray-500">{r.manifest ? `${r.manifest.vendor} · v${r.manifest.version}` : 'Manifest no longer valid'}</span>
            <span className="truncate font-mono text-xs text-gray-500" title={r.endpointUrl}>{r.endpointUrl}</span>
            {!r.active && <span className="rounded bg-gray-100 px-1.5 py-0.5 text-[11px] font-medium text-gray-600">Paused</span>}
            <span className="ml-auto flex gap-3 text-xs">
              <button type="button" className="text-brand-600 hover:underline" onClick={() => act(() => updateM.mutateAsync({ id: r.id, active: !r.active }), r.active ? 'Paused' : 'Resumed')}>
                {r.active ? 'Pause' : 'Resume'}
              </button>
              <button type="button" className="text-brand-600 hover:underline" onClick={async () => {
                if (!await confirm({ title: 'Make a new secret?', message: 'The tool will refuse requests until it has the new secret.', confirmLabel: 'New secret' })) return
                try { const s = await rotateM.mutateAsync({ id: r.id }); setSecret({ key: r.key, secret: s.secret }) } catch (err) { toast.error(err instanceof Error ? err.message : 'Could not do that') }
              }}>New secret</button>
              <button type="button" className="text-red-600 hover:underline" onClick={async () => {
                if (!await confirm({ title: `Remove ${r.manifest?.name ?? r.key}?`, message: 'It stops running on new articles. Its past results stay on the articles.', confirmLabel: 'Remove', danger: true })) return
                await act(() => removeM.mutateAsync({ id: r.id }), 'Removed')
              }}>Remove</button>
            </span>
          </li>
        ))}
        {!listQ.isLoading && (listQ.data ?? []).length === 0 && <li className="py-3 text-sm text-gray-500">No third-party tools registered.</li>}
      </ul>

      <form onSubmit={register} className="mt-5 space-y-3 border-t border-gray-100 pt-4">
        <p className="text-sm font-medium text-gray-900">Register a tool</p>
        <label className="block text-xs font-medium text-gray-700">
          Manifest (JSON)
          <textarea value={manifest} onChange={e => setManifest(e.target.value)} rows={14} spellCheck={false}
            className="mt-1 block w-full rounded-lg border border-gray-300 px-3 py-2 font-mono text-xs focus:outline-none focus:ring-2 focus:ring-brand-500" />
        </label>
        <label className="block text-xs font-medium text-gray-700">
          Address PubFlow sends articles to
          <input value={endpointUrl} onChange={e => setEndpointUrl(e.target.value)} placeholder="https://tools.example.com/pubflow" required
            className="mt-1 block w-full max-w-xl rounded-lg border border-gray-300 px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-brand-500" />
        </label>
        <Button type="submit" loading={registerM.isPending}>Register</Button>
      </form>
    </div>
  )
}

export default function ToolsPage() {
  const { user } = useAuth()
  const canSet = !!user && isSetupManager(user.role)
  const isAdmin = !!user && isAuditViewer(user.role)

  if (user && !canSet) {
    return <p className="py-8 text-sm text-gray-500">Tools are set up by organisation admins, the editor-in-chief and production editors.</p>
  }
  return (
    <div className="max-w-5xl space-y-5">
      <div>
        <h1 className="text-2xl font-semibold text-gray-900">Tools</h1>
        <p className="mt-1 text-sm text-gray-500">Every tool that works on articles, switched on or off for every journal. A publisher or a single journal can override this on its own page.</p>
      </div>
      <div className="rounded-xl border border-gray-200 bg-white">
        <ToolsPanel scope={{ kind: 'organisation' }} canEdit={canSet} />
      </div>
      {isAdmin && <Registrations />}
    </div>
  )
}
