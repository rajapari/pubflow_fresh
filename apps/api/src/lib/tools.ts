// Tool registry (X2), API side: which tools are switched on for an article's
// journal, and which third-party tools to run at a stage.
import type { PrismaClient } from '@pubflow/db'
import { TRPCError } from '@trpc/server'
import { BUILTIN_TOOLS, ToolManifestSchema, type ToolManifest } from '@pubflow/types'

type Row = { toolKey: string; enabled: boolean; publisherId: string | null; publicationId: string | null }
const rank = (r: Row) => (r.publicationId ? 0 : r.publisherId ? 1 : 2)

/** For one journal: is a tool on? The most specific setting wins (journal,
 *  then publisher, then organisation); without one, a tool is on. */
export async function toolSwitches(prisma: PrismaClient, tenantId: string, publicationId: string | null) {
  const pub = publicationId
    ? await prisma.publication.findUnique({ where: { id: publicationId }, select: { publisherId: true } })
    : null
  const rows: Row[] = await prisma.toolSetting.findMany({
    where: {
      tenantId,
      OR: [
        { publisherId: null, publicationId: null },
        ...(pub?.publisherId ? [{ publisherId: pub.publisherId, publicationId: null }] : []),
        ...(publicationId ? [{ publicationId }] : []),
      ],
    },
    select: { toolKey: true, enabled: true, publisherId: true, publicationId: true },
  })
  const winner = new Map<string, Row>()
  for (const r of rows) {
    const cur = winner.get(r.toolKey)
    if (!cur || rank(r) < rank(cur)) winner.set(r.toolKey, r)
  }
  return (key: string) => winner.get(key)?.enabled ?? true
}

/** A registration's manifest, re-checked on every read: a row edited by
 *  hand never reaches a worker unvalidated. */
export function registrationManifest(manifest: unknown): ToolManifest | null {
  const r = ToolManifestSchema.safeParse(manifest)
  return r.success ? r.data : null
}

/** Third-party tools for this stage that are switched on for the journal. */
export async function externalToolsAt(
  prisma: PrismaClient, tenantId: string, stage: string, isOn: (key: string) => boolean,
) {
  const regs = await prisma.toolRegistration.findMany({ where: { tenantId, active: true }, select: { id: true, manifest: true } })
  return regs.filter(r => {
    const m = registrationManifest(r.manifest)
    return m && m.stage === stage && isOn(m.key)
  })
}

/** Where a third-party tool may be called. On a live site: https, and never
 *  an internal address (the worker sits next to the database and storage). */
export function assertToolEndpoint(url: string): void {
  let u: URL
  try { u = new URL(url) } catch { throw new TRPCError({ code: 'BAD_REQUEST', message: 'The tool address is not a valid URL' }) }
  if (u.username || u.password) throw new TRPCError({ code: 'BAD_REQUEST', message: 'Put credentials in the tool, not in its address' })
  if (process.env.NODE_ENV !== 'production') {
    if (!/^https?:$/.test(u.protocol)) throw new TRPCError({ code: 'BAD_REQUEST', message: 'The tool address must start with http:// or https://' })
    return
  }
  if (u.protocol !== 'https:') throw new TRPCError({ code: 'BAD_REQUEST', message: 'The tool address must use https://' })
  const host = u.hostname.replace(/^\[|\]$/g, '')
  const internal = host === '::1' || !host.includes('.') || /^(127|10|0|169\.254|192\.168|172\.(1[6-9]|2\d|3[01]))\./.test(host)
    || /^(f[cd]|fe80)/i.test(host) || /\.(local|localhost|internal)$/i.test(host)
  if (internal) throw new TRPCError({ code: 'BAD_REQUEST', message: 'The tool must be at a public address' })
}

export const BUILTIN_KEYS = new Set(BUILTIN_TOOLS.map(t => t.key))
