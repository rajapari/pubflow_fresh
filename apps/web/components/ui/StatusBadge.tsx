import { cn, STATUS_COLORS, labelFor } from '@/lib/utils'

export function StatusBadge({ status, className }: { status: string; className?: string }) {
  return (
    <span className={cn('inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium',
      STATUS_COLORS[status] ?? 'bg-gray-100 text-gray-600', className)}>
      {labelFor(status)}
    </span>
  )
}
