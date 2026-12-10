'use client'
import Link from 'next/link'
import { FileText, Clock, CheckCircle, TrendingUp, BookOpen, Image, Type, Eye, UserCheck, ShieldAlert, Wallet, Megaphone, BarChart2 } from 'lucide-react'
import { trpc } from '@/components/providers'
import { StatusBadge } from '@/components/ui/StatusBadge'
import { formatDate } from '@/lib/utils'
import { useAuth } from '@/hooks/useAuth'

export default function DashboardPage() {
  const { user } = useAuth()
  const statsQuery    = trpc.submission.stats.useQuery()
  const noSubmissions = ['FINANCE_MANAGER', 'MARKETING_MANAGER', 'BOARD_MEMBER', 'READER'].includes(user?.role ?? '')
  const recentQuery   = trpc.submission.list.useQuery({ page: 1, limit: 5 }, { enabled: !!user && !noSubmissions })
  const guestIssuesQ  = trpc.issue.myGuestIssues.useQuery(undefined, { enabled: user?.role === 'GUEST_EDITOR' })
  const vendorQ       = trpc.vendor.mine.useQuery(undefined, { enabled: !!user?.vendorId })

  const sc = statsQuery.data?.statusCounts ?? {}
  const inReview = (sc['SUBMITTED'] ?? 0) + (sc['DESK_REVIEW'] ?? 0) + (sc['PEER_REVIEW'] ?? 0)
  const accepted = (sc['ACCEPTED'] ?? 0) + (sc['COPY_EDITING'] ?? 0) + (sc['ARTWORK_PROCESSING'] ?? 0) + (sc['TYPESETTING'] ?? 0) + (sc['PROOF_REVIEW'] ?? 0) + (sc['APPROVED'] ?? 0)
  const published = sc['PUBLISHED'] ?? 0

  const count = (...statuses: string[]) =>
    statsQuery.isLoading ? '—' : statuses.reduce((n, st) => n + (sc[st] ?? 0), 0)

  // A vendor only has papers in production, so "In Review" and "Published"
  // would always be empty: show where the production work stands instead.
  const stats = user?.vendorId ? [
    { label: 'In Production',         value: statsQuery.isLoading ? '—' : accepted,      icon: FileText, color: 'text-blue-600   bg-blue-50'   },
    { label: 'Copy Editing',          value: count('ACCEPTED', 'COPY_EDITING'),          icon: BookOpen, color: 'text-yellow-600 bg-yellow-50' },
    { label: 'Artwork & Typesetting', value: count('ARTWORK_PROCESSING', 'TYPESETTING'), icon: Type,     color: 'text-green-600  bg-green-50'  },
    { label: 'Proofing',              value: count('PROOF_REVIEW', 'APPROVED'),          icon: Eye,      color: 'text-purple-600 bg-purple-50' },
  ] : [
    { label: 'Total Submissions', value: statsQuery.data?.total ?? '—',  icon: FileText,    color: 'text-blue-600   bg-blue-50'   },
    { label: 'In Review',         value: statsQuery.isLoading ? '—' : inReview, icon: Clock,       color: 'text-yellow-600 bg-yellow-50' },
    { label: 'In Production',     value: statsQuery.isLoading ? '—' : accepted, icon: CheckCircle, color: 'text-green-600  bg-green-50'  },
    { label: 'Published',         value: statsQuery.isLoading ? '—' : published, icon: TrendingUp, color: 'text-purple-600 bg-purple-50' },
  ]

  // Mirrors Sidebar.tsx's per-item role lists — an author has no business in
  // any of these editorial-production areas and would only find 403s there.
  const quickLinksAll = [
    { label: 'Editorial',   href: '/dashboard/editorial',   icon: BookOpen, desc: user?.vendorId ? 'Assign copy editors and move papers along' : 'Manage incoming submissions and reviews',  roles: ['SUPER_ADMIN','EDITOR_IN_CHIEF','SECTION_EDITOR','MANAGING_EDITOR','GUEST_EDITOR','PRODUCTION_EDITOR','VENDOR_MANAGER'] },
    { label: 'Co-authored papers', href: '/dashboard/coauthor', icon: UserCheck, desc: 'Confirm or decline your authorship', roles: ['AUTHOR','CO_AUTHOR'] },
    { label: 'Artwork',     href: '/dashboard/artwork',     icon: Image,    desc: 'Review and approve figures & assets',      roles: ['SUPER_ADMIN','EDITOR_IN_CHIEF','PRODUCTION_EDITOR','VENDOR_MANAGER','ARTWORK_EDITOR'] },
    { label: 'Typesetting', href: '/dashboard/typesetting', icon: Type,     desc: 'Trigger PDF generation and monitor outputs', roles: ['SUPER_ADMIN','EDITOR_IN_CHIEF','PRODUCTION_EDITOR','VENDOR_MANAGER','TYPESETTER'] },
    { label: 'Proofing',    href: '/dashboard/proofing',    icon: Eye,      desc: 'Proof review sign-off workflow',           roles: ['SUPER_ADMIN','EDITOR_IN_CHIEF','SECTION_EDITOR','PRODUCTION_EDITOR','VENDOR_MANAGER','PROOF_READER'] },
    { label: 'Research integrity', href: '/dashboard/integrity', icon: ShieldAlert, desc: 'Screening and similarity reports, notices', roles: ['RESEARCH_INTEGRITY_OFFICER'] },
    { label: 'Finance',     href: '/dashboard/finance',     icon: Wallet,   desc: 'APC invoices, waivers and agreements',     roles: ['FINANCE_MANAGER'] },
    { label: 'Marketing',   href: '/dashboard/marketing',   icon: Megaphone, desc: 'Promotion kits and journal descriptions', roles: ['MARKETING_MANAGER'] },
    { label: 'Analytics',   href: '/dashboard/analytics',   icon: BarChart2, desc: 'Journal statistics',                      roles: ['BOARD_MEMBER','MARKETING_MANAGER'] },
  ]
  const quickLinks = quickLinksAll.filter(ql => !!user && ql.roles.includes(user.role))

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold text-gray-900">Dashboard</h1>
        <p className="mt-1 text-sm text-gray-500">Overview of your publishing workflow</p>
      </div>

      {vendorQ.data && (
        <div className="rounded-xl border border-teal-200 bg-teal-50 px-5 py-3 text-sm text-teal-800">
          <span className="font-medium">{vendorQ.data.name}</span> · you work on{' '}
          {vendorQ.data.publications.length
            ? vendorQ.data.publications.map(p => p.title).join(', ')
            : 'no journals yet (ask the editor-in-chief to assign some)'}
        </div>
      )}

      {(guestIssuesQ.data?.length ?? 0) > 0 && (
        <div className="rounded-xl border border-gray-200 bg-white p-5">
          <h2 className="text-sm font-medium text-gray-900 mb-3">Your special issues</h2>
          <ul className="space-y-2">
            {guestIssuesQ.data!.map(i => (
              <li key={i.id} className="text-sm">
                <span className="font-medium text-gray-900">{i.title ?? `Special issue ${i.year}`}</span>
                <span className="text-gray-500"> · {i.publication.title}</span>
                {i.submissionDeadline && <span className="text-gray-400"> · submissions until {formatDate(i.submissionDeadline)}</span>}
                {!i.acceptingSubmissions && <span className="text-amber-600"> · closed to new submissions</span>}
              </li>
            ))}
          </ul>
          <Link href="/dashboard/editorial" className="mt-3 inline-block text-xs font-medium text-brand-600 hover:text-brand-700">Open the editorial queue →</Link>
        </div>
      )}

      {/* Stats */}
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        {stats.map((s) => {
          const Icon = s.icon
          return (
            <div key={s.label} className="rounded-xl border border-gray-200 bg-white p-5">
              <div className="flex items-center justify-between">
                <div>
                  <p className="text-sm text-gray-500">{s.label}</p>
                  <p className="mt-1.5 text-2xl font-semibold text-gray-900">{s.value}</p>
                </div>
                <div className={`rounded-lg p-2.5 ${s.color}`}><Icon size={20} /></div>
              </div>
            </div>
          )
        })}
      </div>

      {/* Pipeline status breakdown */}
      {statsQuery.data && (
        <div className="rounded-xl border border-gray-200 bg-white p-5">
          <h2 className="text-sm font-medium text-gray-900 mb-3">Pipeline Breakdown</h2>
          <div className="flex flex-wrap gap-2">
            {Object.entries(sc)
              .filter(([, count]) => count > 0)
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([status, count]) => (
                <Link
                  key={status}
                  href={`/dashboard/submissions?status=${status}`}
                  className="flex items-center gap-1.5 rounded-full border border-gray-200 px-3 py-1 text-xs hover:bg-gray-50 transition-colors"
                >
                  <StatusBadge status={status} />
                  <span className="font-semibold text-gray-700">{count}</span>
                </Link>
              ))}
          </div>
        </div>
      )}

      <div className={`grid grid-cols-1 gap-4 ${quickLinks.length > 0 ? 'lg:grid-cols-2' : ''}`}>
        {/* Recent submissions */}
        {!noSubmissions && (
        <div className="rounded-xl border border-gray-200 bg-white overflow-hidden">
          <div className="flex items-center justify-between px-5 py-4 border-b border-gray-200">
            <h2 className="font-medium text-gray-900">Recent Submissions</h2>
            <Link href="/dashboard/submissions" className="text-xs text-brand-600 hover:text-brand-700 font-medium">View all →</Link>
          </div>
          {recentQuery.isLoading ? (
            <div className="flex items-center justify-center py-10">
              <div className="h-5 w-5 animate-spin rounded-full border-2 border-brand-500 border-t-transparent" />
            </div>
          ) : !recentQuery.data?.submissions.length ? (
            <div className="flex flex-col items-center py-10">
              <p className="text-sm text-gray-500">No submissions yet</p>
              {!user?.vendorId && <Link href="/dashboard/submissions/new" className="mt-2 text-sm text-brand-600 hover:underline">Create your first submission →</Link>}
            </div>
          ) : (
            <ul className="divide-y divide-gray-100">
              {recentQuery.data.submissions.map((sub: any) => (
                <li key={sub.id}>
                  <Link href={`/dashboard/submissions/${sub.id}`} className="flex items-center justify-between px-5 py-3 hover:bg-gray-50 transition-colors">
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-medium text-gray-900">{sub.title}</p>
                      <p className="text-xs text-gray-400">{formatDate(sub.createdAt)}</p>
                    </div>
                    <StatusBadge status={sub.status} className="ml-3 shrink-0" />
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </div>
        )}

        {/* Quick links — hidden entirely when the user's role has no editorial-production area to show */}
        {quickLinks.length > 0 && (
        <div className="rounded-xl border border-gray-200 bg-white overflow-hidden">
          <div className="px-5 py-4 border-b border-gray-200">
            <h2 className="font-medium text-gray-900">Workflow Areas</h2>
          </div>
          <ul className="divide-y divide-gray-100">
            {quickLinks.map((ql) => {
              const Icon = ql.icon
              return (
                <li key={ql.href}>
                  <Link href={ql.href} className="flex items-center gap-3 px-5 py-3.5 hover:bg-gray-50 transition-colors">
                    <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-brand-50">
                      <Icon size={16} className="text-brand-600" />
                    </div>
                    <div>
                      <p className="text-sm font-medium text-gray-900">{ql.label}</p>
                      <p className="text-xs text-gray-500">{ql.desc}</p>
                    </div>
                  </Link>
                </li>
              )
            })}
          </ul>
        </div>
        )}
      </div>
    </div>
  )
}
