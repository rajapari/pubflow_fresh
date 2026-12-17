'use client'

// The workspace shell (W1, rule 1 of section W): left, the person's tasks
// and this work's files at this stage; centre, the editor registered for
// the file's kind and format; right, author queries, bot reports and the
// file's history. What they may do with each file is the permission matrix's
// (W19); the server lists and opens only what the matrix allows.
import React from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { ACCESS_LEVELS, isEditorialStaff, isProductionManager, type Access, type FileKind, type UserRole } from '@pubflow/types'
import { trpc } from '@/lib/trpc-client'
import { useAuth } from '@/hooks/useAuth'
import { cn } from '@/lib/utils'
import { StatusBadge } from '@/components/ui/StatusBadge'
import { AuthorQueries } from '@/components/ui/AuthorQueries'
import { ToolRuns } from '@/components/ui/ToolRuns'
import { FileHistoryPanel } from '@/components/ui/FileHistoryPanel'
import { EDITOR_COMPONENTS, type OpenedFile } from '@/components/workspace/editors'

type ShellFile = { file: FileKind; access: Access; editor: string; editorLabel: string; inBrowser: Access; fullEditor: string | null; count: number }
type Assignment = { type: 'review' | 'proof' | 'copyedit'; id: string; status: string; href: string }
type Task = { submissionId: string; title: string; status: string; publication: string | null; flow: string; rows: readonly string[]; files: ShellFile[]; assignments: Assignment[] }

export const FILE_LABELS: Record<FileKind, string> = {
  manuscript: 'Manuscript', master: 'Content master', artwork: 'Figures', cover: 'Cover', proof: 'Proofs',
  template: 'Page templates', epub: 'Ebook', index: 'Index', metadata: 'Details',
}
export const ACCESS_LABELS: Record<Access, string> = {
  none: 'No access', read: 'Read', comment: 'Comment', suggest: 'Suggest changes', edit: 'Edit',
}
const ACCESS_COLOURS: Record<Access, string> = {
  none: 'bg-gray-100 text-gray-500', read: 'bg-gray-100 text-gray-600', comment: 'bg-blue-50 text-blue-700',
  suggest: 'bg-amber-50 text-amber-700', edit: 'bg-green-50 text-green-700',
}
const ASSIGNMENT_LABELS: Record<Assignment['type'], string> = { review: 'Your review', proof: 'Your proof', copyedit: 'Your copyedit' }
const above = (a: Access, b: Access) => ACCESS_LEVELS.indexOf(a) > ACCESS_LEVELS.indexOf(b)

/** The file to open first: the one they may do most with. */
export function firstFile(files: ShellFile[]): FileKind | null {
  return [...files].sort((a, b) => ACCESS_LEVELS.indexOf(b.access) - ACCESS_LEVELS.indexOf(a.access))[0]?.file ?? null
}

function AccessTag({ access }: { access: Access }) {
  return <span className={cn('rounded-full px-2 py-0.5 text-[11px] font-medium', ACCESS_COLOURS[access])}>{ACCESS_LABELS[access]}</span>
}

export function TaskList({ tasks, current, compact }: { tasks: Task[]; current?: string; compact?: boolean }) {
  if (!tasks.length) return <p className="px-3 py-4 text-sm text-gray-500">Nothing waits for you at the moment.</p>
  return (
    <ul className="divide-y divide-gray-100">
      {tasks.map(t => {
        const file = firstFile(t.files)
        return (
          <li key={t.submissionId}>
            <Link
              href={`/dashboard/workspace/${t.submissionId}${file ? `?file=${file}` : ''}`}
              className={cn('block px-3 py-2.5 hover:bg-gray-50', current === t.submissionId && 'bg-brand-50')}
            >
              <p className={cn('font-medium text-gray-900', compact ? 'line-clamp-2 text-xs' : 'text-sm')}>{t.title}</p>
              <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-gray-500">
                <StatusBadge status={t.status} />
                {!compact && t.publication && <span>{t.publication}</span>}
                {t.assignments.map(a => <span key={a.id} className="rounded-full bg-purple-50 px-2 py-0.5 font-medium text-purple-700">{ASSIGNMENT_LABELS[a.type]}</span>)}
              </div>
              {!compact && (
                <p className="mt-1 text-xs text-gray-500">
                  {t.files.filter(f => above(f.access, 'read')).map(f => `${ACCESS_LABELS[f.access]}: ${FILE_LABELS[f.file].toLowerCase()}`).join(' · ') || 'Read for context'}
                </p>
              )}
            </Link>
          </li>
        )
      })}
    </ul>
  )
}

function RightPanel({ submissionId, role }: { submissionId: string; role: UserRole }) {
  const staff = isEditorialStaff(role) || isProductionManager(role)
  const tabs = [
    { id: 'queries', label: 'Queries' },
    // Bot reports are for the people who act on them (author-view.ts hides them from authors).
    ...(staff ? [{ id: 'bots', label: 'Bot reports' }] : []),
    { id: 'history', label: 'History' },
  ] as const
  const [tab, setTab] = React.useState<string>('queries')
  return (
    <aside className="flex w-80 shrink-0 flex-col overflow-hidden rounded-lg border border-gray-200 bg-white">
      <div className="flex border-b border-gray-200 text-sm">
        {tabs.map(t => (
          <button key={t.id} onClick={() => setTab(t.id)}
            className={cn('flex-1 px-3 py-2 font-medium', tab === t.id ? 'border-b-2 border-brand-500 text-brand-700' : 'text-gray-500 hover:text-gray-700')}>
            {t.label}
          </button>
        ))}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-3 text-sm">
        {tab === 'queries' && <><AuthorQueries submissionId={submissionId} /><p className="mt-3 text-xs text-gray-400">Comments made inside a file stay with the file: in the document editor, or as marks on the proof.</p></>}
        {tab === 'bots' && <><ToolRuns submissionId={submissionId} /><Link href={`/dashboard/submissions/${submissionId}`} className="mt-3 block text-xs font-medium text-brand-600 hover:text-brand-700">All checks on the submission page →</Link></>}
        {tab === 'history' && <><FileHistoryPanel submissionId={submissionId} /><Link href={`/dashboard/submissions/${submissionId}`} className="mt-3 block text-xs font-medium text-brand-600 hover:text-brand-700">The stage history on the submission page →</Link></>}
      </div>
    </aside>
  )
}

export function WorkspaceShell({ submissionId, file }: { submissionId: string; file: FileKind | null }) {
  const router = useRouter()
  const { user } = useAuth()
  const tasksQ = trpc.workspace.tasks.useQuery({})
  const tasks = (tasksQ.data ?? []) as unknown as Task[]
  const task = tasks.find(t => t.submissionId === submissionId)
  const chosen = file ?? (task ? firstFile(task.files) : null) ?? 'manuscript'
  const openQ = trpc.workspace.open.useQuery({ submissionId, file: chosen }, { retry: false })
  const opened = openQ.data as unknown as OpenedFile | undefined
  // A work not on their list (they only read it): its files at this stage
  // are what the opened file's work says; keep the manuscript and details.
  const files: ShellFile[] = task?.files ?? (opened ? [{ file: opened.file as FileKind, access: opened.access, editor: opened.editor, editorLabel: opened.editorLabel, inBrowser: opened.inBrowser, fullEditor: opened.fullEditor, count: opened.count }] : [])
  const Editor = opened ? EDITOR_COMPONENTS[opened.editor] : null

  return (
    <div className="flex h-[calc(100vh-7rem)] gap-3">
      {/* Left: tasks, and this work's files */}
      <aside className="flex w-64 shrink-0 flex-col overflow-hidden rounded-lg border border-gray-200 bg-white">
        <div className="border-b border-gray-200 px-3 py-2">
          <p className="text-xs font-medium uppercase text-gray-400">This work</p>
          <p className="mt-0.5 line-clamp-2 text-sm font-medium text-gray-900">{opened?.work.title ?? task?.title ?? '…'}</p>
        </div>
        <ul className="border-b border-gray-200 py-1">
          {files.map(f => (
            <li key={f.file}>
              <button onClick={() => router.replace(`/dashboard/workspace/${submissionId}?file=${f.file}`)}
                className={cn('flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left text-sm hover:bg-gray-50', f.file === chosen && 'bg-brand-50')}>
                <span className="text-gray-800">{FILE_LABELS[f.file]}{f.count > 1 ? ` (${f.count})` : ''}</span>
                <AccessTag access={f.access} />
              </button>
            </li>
          ))}
          {task?.assignments.map(a => (
            <li key={a.id}><Link href={a.href} className="block px-3 py-1.5 text-sm font-medium text-purple-700 hover:bg-gray-50">{ASSIGNMENT_LABELS[a.type]} →</Link></li>
          ))}
        </ul>
        <p className="px-3 pt-2 text-xs font-medium uppercase text-gray-400">Your tasks</p>
        <div className="min-h-0 flex-1 overflow-y-auto"><TaskList tasks={tasks} current={submissionId} compact /></div>
      </aside>

      {/* Centre: the editor for this file */}
      <section className="flex min-w-0 flex-1 flex-col gap-2">
        {opened && (
          <div className="flex flex-wrap items-center gap-2 rounded-lg border border-gray-200 bg-white px-3 py-2 text-sm">
            <span className="font-medium text-gray-900">{FILE_LABELS[opened.file as FileKind]}</span>
            <span className="text-gray-400">in the {opened.editorLabel.toLowerCase()}</span>
            <AccessTag access={opened.access} />
            <StatusBadge status={opened.work.status} />
            {above(opened.access, opened.inBrowser) && (
              <span className="text-xs text-amber-700">
                {opened.inBrowser === 'none' ? 'Not in the browser yet' : `In the browser: ${ACCESS_LABELS[opened.inBrowser].toLowerCase()}`}
                {opened.fullEditor ? ` (the full editor comes with ${opened.fullEditor})` : ''}{opened.file === 'manuscript' || opened.file === 'master' ? '; upload a new version for the rest' : ''}.
              </span>
            )}
          </div>
        )}
        <div className="min-h-0 flex-1 overflow-auto">
          {openQ.error ? (
            <div className="rounded-lg border border-amber-200 bg-amber-50 p-6 text-sm text-amber-800">{openQ.error.message}</div>
          ) : !opened || !Editor ? (
            <div className="p-6 text-sm text-gray-500">Opening…</div>
          ) : (
            <Editor opened={opened} />
          )}
        </div>
      </section>

      {user && <RightPanel submissionId={submissionId} role={user.role as UserRole} />}
    </div>
  )
}

