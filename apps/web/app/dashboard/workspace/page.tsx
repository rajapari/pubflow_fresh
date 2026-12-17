'use client'

// The workspace (W1): the person's tasks, by their role and the stage each
// work is at. Each opens in the workspace shell with its first file.
import { trpc } from '@/lib/trpc-client'
import { TaskList } from '@/components/workspace/WorkspaceShell'

export default function WorkspacePage() {
  const tasksQ = trpc.workspace.tasks.useQuery({})
  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-2xl font-semibold text-gray-900">Workspace</h1>
        <p className="mt-1 text-sm text-gray-500">The works where you have something to do at their current stage. Open one to work on its files in the browser.</p>
      </div>
      <div className="rounded-xl border border-gray-200 bg-white">
        {tasksQ.isLoading ? <p className="p-4 text-sm text-gray-500">Loading your tasks…</p>
          : tasksQ.error ? <p className="p-4 text-sm text-red-600">{tasksQ.error.message}</p>
          : <TaskList tasks={(tasksQ.data ?? []) as never} />}
      </div>
    </div>
  )
}
