'use client'

// The workspace shell for one work (W1): ?file= picks the file to open.
import { useParams, useSearchParams } from 'next/navigation'
import { FILE_KINDS, type FileKind } from '@pubflow/types'
import { WorkspaceShell } from '@/components/workspace/WorkspaceShell'

export default function WorkspaceWorkPage() {
  const { id } = useParams<{ id: string }>()
  const asked = useSearchParams().get('file')
  const file = (FILE_KINDS as readonly string[]).includes(asked ?? '') ? (asked as FileKind) : null
  return <WorkspaceShell submissionId={id} file={file} />
}
