'use client'

// The online proof workbench on its own page (components/workspace/ProofWorkbench.tsx).
import { useParams } from 'next/navigation'
import { ProofWorkbench } from '@/components/workspace/ProofWorkbench'

export default function ProofWorkbenchPage() {
  const { reviewId } = useParams<{ id: string; reviewId: string }>()
  return <ProofWorkbench reviewId={reviewId} />
}
