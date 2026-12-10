// A bot report's status in words. Reports store short codes ('done',
// 'skipped', …) and, when something went wrong, a technical message.
export interface ReportState { label: string; tone: 'green' | 'amber' | 'red' | 'gray'; reason?: string }

const STATES: Record<string, Omit<ReportState, 'reason'>> = {
  done: { label: 'Done', tone: 'green' },        pass: { label: 'Passed', tone: 'green' },
  warn: { label: 'Warnings', tone: 'amber' },    pending: { label: 'Running', tone: 'amber' },
  fail: { label: 'Needs attention', tone: 'red' }, error: { label: 'Could not run', tone: 'red' },
  skipped: { label: 'Not run', tone: 'gray' },
}

export function reportState(report: unknown): ReportState | null {
  if (!report || typeof report !== 'object') return null
  const { status = '', reason, error } = report as { status?: string; reason?: string; error?: string }
  // The similarity service can't report back to a local address. Older
  // reports recorded that as an error; newer ones as skipped.
  const notSetUp = /internal ip/i.test(error ?? '') || /no similarity provider|public (web )?address/i.test(reason ?? '')
  if (notSetUp) return { label: 'Not set up', tone: 'gray', reason: 'The similarity service is not set up here.' }
  const known = STATES[status] ?? { label: status || 'Unknown', tone: 'gray' as const }
  return { ...known, reason: reason ?? (error ? 'Something went wrong while this check ran.' : undefined) }
}
