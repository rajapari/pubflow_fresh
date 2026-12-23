'use client'
import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { LayoutDashboard, FileText, BookOpen, Users, Image, Type, Eye, Settings, BookMarked, PenLine, MessageSquare, BarChart2, UserCog, CreditCard, ChevronRight, Building2, UserCheck, ShieldAlert, Wallet, Megaphone, Truck, History, Plug, Wrench, FileUp, Library, Layers } from 'lucide-react'
import { cn, ROLE_LABELS } from '@/lib/utils'
import { useAuth } from '@/hooks/useAuth'

// Roles that have no submission list (finance, marketing, board, readers)
// get the areas built for them instead.
const NO_SUBMISSIONS = ['FINANCE_MANAGER','MARKETING_MANAGER','BOARD_MEMBER','READER']
// Who gets the Editorial page. The page itself checks the same list (OBS-47).
export const EDITORIAL_PAGE_ROLES = ['SUPER_ADMIN','EDITOR_IN_CHIEF','SECTION_EDITOR','MANAGING_EDITOR','GUEST_EDITOR','PRODUCTION_EDITOR','VENDOR_MANAGER','PUBLISHER_MANAGER','ACQUISITIONS_EDITOR','VOLUME_EDITOR','PROJECT_EDITOR']
const PROD = ['SUPER_ADMIN','EDITOR_IN_CHIEF','PRODUCTION_EDITOR','VENDOR_MANAGER','PUBLISHER_MANAGER','PROJECT_EDITOR']
// Book roles that hand out the roles below them (X5).
const BOOK_ASSIGNERS = ['SUPER_ADMIN','EDITOR_IN_CHIEF','PUBLISHER_MANAGER','ACQUISITIONS_EDITOR','VOLUME_EDITOR','PROJECT_EDITOR']

type NavItem = { label: string; href: string; icon: typeof LayoutDashboard; roles: string[]; exclude?: string[] }

const NAV: NavItem[] = [
  { label:'Dashboard',    href:'/dashboard',             icon:LayoutDashboard, roles:['ALL'] },
  // Every role that works on files (W1); finance, the board and readers have none.
  { label:'Workspace',    href:'/dashboard/workspace',    icon:Layers,          roles:['ALL'], exclude:['FINANCE_MANAGER','BOARD_MEMBER','READER'] },
  { label:'Submissions',  href:'/dashboard/submissions',  icon:FileText,        roles:['ALL'], exclude:NO_SUBMISSIONS },
  { label:'Co-authored',  href:'/dashboard/coauthor',     icon:UserCheck,       roles:['AUTHOR','CO_AUTHOR','CHAPTER_AUTHOR'] },
  { label:'Publishers',   href:'/dashboard/publishers',   icon:Building2,       roles:['SUPER_ADMIN','EDITOR_IN_CHIEF','PRODUCTION_EDITOR'] },
  { label:'Publications', href:'/dashboard/publications', icon:BookOpen,        roles:['SUPER_ADMIN','EDITOR_IN_CHIEF','SECTION_EDITOR','PRODUCTION_EDITOR'] },
  // PEER_REVIEWER has its own dedicated "Reviews" page below: the Editorial
  // queue's actions never pass for a reviewer. Production editors and vendor
  // project managers see only the Production tab there; managing and guest
  // editors only the peer-review tabs (guest editors: their special issue).
  { label:'Editorial',    href:'/dashboard/editorial',    icon:Users,           roles:EDITORIAL_PAGE_ROLES },
  { label:'Reviews',      href:'/dashboard/reviews',      icon:MessageSquare,   roles:['SUPER_ADMIN','EDITOR_IN_CHIEF','SECTION_EDITOR','MANAGING_EDITOR','GUEST_EDITOR','PEER_REVIEWER','PUBLISHER_MANAGER','ACQUISITIONS_EDITOR','VOLUME_EDITOR'] },
  { label:'Copy Editing', href:'/dashboard/copyediting',  icon:PenLine,         roles:[...PROD,'SECTION_EDITOR','COPY_EDITOR'] },
  { label:'Artwork',      href:'/dashboard/artwork',       icon:Image,           roles:[...PROD,'ARTWORK_EDITOR'] },
  { label:'Typesetting',  href:'/dashboard/typesetting',   icon:Type,            roles:[...PROD,'TYPESETTER'] },
  { label:'Proofing',     href:'/dashboard/proofing',      icon:Eye,             roles:[...PROD,'SECTION_EDITOR','PROOF_READER'] },
  { label:'Integrity',    href:'/dashboard/integrity',     icon:ShieldAlert,     roles:['SUPER_ADMIN','EDITOR_IN_CHIEF','RESEARCH_INTEGRITY_OFFICER'] },
  { label:'Finance',      href:'/dashboard/finance',       icon:Wallet,          roles:['SUPER_ADMIN','EDITOR_IN_CHIEF','FINANCE_MANAGER'] },
  { label:'Marketing',    href:'/dashboard/marketing',     icon:Megaphone,       roles:['SUPER_ADMIN','EDITOR_IN_CHIEF','MARKETING_MANAGER'] },
  { label:'Analytics',    href:'/dashboard/analytics',     icon:BarChart2,       roles:['SUPER_ADMIN','EDITOR_IN_CHIEF','SECTION_EDITOR','MANAGING_EDITOR','BOARD_MEMBER','MARKETING_MANAGER'] },
]

const SETTINGS_NAV = [
  { label:'General',  href:'/dashboard/settings',          icon:Settings,    roles:['SUPER_ADMIN','EDITOR_IN_CHIEF'] },
  { label:'Team',     href:'/dashboard/settings/users',    icon:UserCog,     roles:['SUPER_ADMIN','EDITOR_IN_CHIEF'] },
  { label:'Vendors',  href:'/dashboard/settings/vendors',  icon:Truck,       roles:['SUPER_ADMIN','EDITOR_IN_CHIEF'] },
  { label:'Billing',  href:'/dashboard/settings/billing',  icon:CreditCard,  roles:['SUPER_ADMIN','EDITOR_IN_CHIEF'] },
  { label:'Audit log', href:'/dashboard/settings/audit',   icon:History,     roles:['SUPER_ADMIN','EDITOR_IN_CHIEF'] },
  { label:'Outside services', href:'/dashboard/settings/integrations', icon:Plug, roles:['SUPER_ADMIN','EDITOR_IN_CHIEF'] },
  { label:'Book roles', href:'/dashboard/settings/book-roles', icon:Library, roles:BOOK_ASSIGNERS },
  { label:'Import structure', href:'/dashboard/settings/import', icon:FileUp, roles:['SUPER_ADMIN','EDITOR_IN_CHIEF','PUBLISHER_MANAGER'] },
  { label:'Tools',    href:'/dashboard/settings/tools',    icon:Wrench,      roles:['SUPER_ADMIN','EDITOR_IN_CHIEF','PRODUCTION_EDITOR'] },
]

export function Sidebar() {
  const pathname = usePathname()
  const { user }  = useAuth()
  const role      = user?.role ?? ''

  const visible  = NAV.filter(n => (n.roles.includes('ALL') || n.roles.includes(role)) && !n.exclude?.includes(role))
  const settingsVisible = SETTINGS_NAV.filter(n => n.roles.includes(role))
  const inSettings = pathname.startsWith('/dashboard/settings')

  return (
    <aside className="flex w-60 flex-col border-r border-gray-200 bg-white">
      <div className="flex h-16 items-center gap-2.5 border-b border-gray-200 px-5">
        <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-brand-500">
          <BookMarked size={18} className="text-white" />
        </div>
        <span className="text-base font-semibold text-gray-900">PubFlow</span>
      </div>

      <nav className="flex-1 overflow-y-auto px-3 py-4">
        <ul className="space-y-0.5">
          {visible.map((item) => {
            const active = item.href === '/dashboard' ? pathname === '/dashboard' : pathname.startsWith(item.href)
            const Icon = item.icon
            return (
              <li key={item.href}>
                <Link href={item.href} className={cn(
                  'flex items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium transition-colors',
                  active ? 'bg-brand-50 text-brand-600' : 'text-gray-600 hover:bg-gray-100 hover:text-gray-900'
                )}>
                  <Icon size={16} className={active ? 'text-brand-500' : 'text-gray-400'} />
                  {item.label}
                </Link>
              </li>
            )
          })}

          {/* Settings group */}
          {settingsVisible.length > 0 && (
            <li className="pt-2">
              <p className="mb-1 px-3 text-xs font-semibold uppercase tracking-wider text-gray-400">Settings</p>
              <ul className="space-y-0.5">
                {settingsVisible.map(item => {
                  const active = item.href === '/dashboard/settings'
                    ? pathname === '/dashboard/settings'
                    : pathname.startsWith(item.href)
                  const Icon = item.icon
                  return (
                    <li key={item.href}>
                      <Link href={item.href} className={cn(
                        'flex items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium transition-colors',
                        active ? 'bg-brand-50 text-brand-600' : 'text-gray-600 hover:bg-gray-100 hover:text-gray-900'
                      )}>
                        <Icon size={16} className={active ? 'text-brand-500' : 'text-gray-400'} />
                        {item.label}
                      </Link>
                    </li>
                  )
                })}
              </ul>
            </li>
          )}
        </ul>
      </nav>

      {user && (
        <div className="border-t border-gray-200 px-4 py-3">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-full bg-brand-100 text-xs font-semibold text-brand-600">
              {user.firstName?.[0]?.toUpperCase() ?? user.email[0]?.toUpperCase()}
            </div>
            <div className="min-w-0 flex-1">
              <p className="truncate text-xs font-medium text-gray-900">
                {user.firstName ? `${user.firstName} ${user.lastName ?? ''}`.trim() : user.email}
              </p>
              <p className="truncate text-xs text-gray-400">{ROLE_LABELS[user.role] ?? user.role}</p>
            </div>
          </div>
        </div>
      )}
    </aside>
  )
}
