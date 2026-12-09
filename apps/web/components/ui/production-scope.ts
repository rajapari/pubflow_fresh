// Where a production setting (style profile, layout template, setup file)
// applies: one journal, all of one publisher's journals, or the whole
// organisation. The most specific one wins — same order as the API's
// lib/production-scope.ts.

export type PanelScope =
  | { kind: 'journal'; publicationId: string; publisherId: string | null; publisherName?: string | null }
  | { kind: 'publisher'; publisherId: string; publisherName?: string | null }

export type Level = 'journal' | 'publisher' | 'organisation'

type Scoped = { publicationId: string | null; publisherId?: string | null }

const RANK: Record<Level, number> = { journal: 0, publisher: 1, organisation: 2 }

export function levelOf(row: Scoped): Level {
  if (row.publicationId) return 'journal'
  if (row.publisherId) return 'publisher'
  return 'organisation'
}

export function levelsFor(scope: PanelScope): { level: Level; label: string }[] {
  const pub = scope.publisherName ? `All ${scope.publisherName} journals` : 'All of this publisher’s journals'
  if (scope.kind === 'publisher') {
    return [{ level: 'publisher', label: pub }, { level: 'organisation', label: 'Every journal (organisation-wide)' }]
  }
  return [
    { level: 'journal', label: 'This journal' },
    ...(scope.publisherId ? [{ level: 'publisher' as const, label: pub }] : []),
    { level: 'organisation', label: 'Every journal (organisation-wide)' },
  ]
}

export function scopeInput(scope: PanelScope, level: Level): { publicationId?: string; publisherId?: string } {
  if (level === 'journal' && scope.kind === 'journal') return { publicationId: scope.publicationId }
  if (level === 'publisher' && scope.publisherId) return { publisherId: scope.publisherId }
  return {}
}

export function listInput(scope: PanelScope) {
  return scope.kind === 'journal' ? { publicationId: scope.publicationId } : { publisherId: scope.publisherId }
}

export function bySpecificity<T extends Scoped>(rows: T[]): T[] {
  return [...rows].sort((a, b) => RANK[levelOf(a)] - RANK[levelOf(b)])
}

export function mostSpecific<T extends Scoped>(rows: T[]): T | undefined {
  return bySpecificity(rows)[0]
}

export function levelPhrase(l: Level, scope: PanelScope): string {
  if (l === 'journal') return 'this journal'
  if (l === 'publisher') return scope.publisherName ? `all ${scope.publisherName} journals` : 'this publisher’s journals'
  return 'every journal'
}

export function levelText(row: Scoped, scope: PanelScope): string {
  return levelPhrase(levelOf(row), scope)
}

