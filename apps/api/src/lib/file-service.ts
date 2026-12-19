// The file service (W2): check-out locks, the manuscript version store, and
// comparing versions. Every way a manuscript changes (an upload, a save from
// the online editor or a WOPI client, a restore) goes through saveVersion,
// so each one is a version with who, which role, which stage and how, and
// none overwrites another person's newer work:
//
// - a save whose session started from a version that is no longer the
//   latest (someone else saved in between) is kept as a version of its own,
//   marked as a conflict, and the latest stays;
// - while someone else holds the check-out, a save is kept the same way;
// - once a work is in production, the author's side only proposes a version
//   for the production editor or publisher manager to approve.
//
// A new latest version re-runs the stage's checks: from artwork on, the
// content master is rebuilt (validating it) and its outputs regenerated.
import { inflateRawSync } from 'node:zlib'
import { TRPCError } from '@trpc/server'
import type { Queue } from 'bullmq'
import type { PrismaClient } from '@pubflow/db'
import {
  MASTER_OUTPUTS, QUEUES, masterKindFor, mastersOpenAt, stageOf, uploadNeedsApproval, workflowFor,
  type AuthUser, type QueueName, type UserRole,
} from '@pubflow/types'
import { hasMaster, queueMasterBuild } from './content-master.js'
import { prepareBlindCopyForLatest } from './blind-review.js'

type Queues = Record<QueueName, Queue>

// ── Check-out locks ─────────────────────────────────────

export const LOCK_TTL_MS = 30 * 60 * 1000
const FILE = 'manuscript'

const holderName = (u: { firstName: string | null; lastName: string | null; email: string }) =>
  [u.firstName, u.lastName].filter(Boolean).join(' ') || u.email

/** The check-out in force on a work's manuscript, if any. */
export async function activeLock(prisma: PrismaClient, submissionId: string) {
  const lock = await prisma.fileLock.findUnique({
    where: { submissionId_fileKind: { submissionId, fileKind: FILE } },
    include: { user: { select: { id: true, firstName: true, lastName: true, email: true } } },
  })
  return lock && lock.expiresAt > new Date() ? lock : null
}

/** Someone else's check-out, if there is one. */
export async function lockedByOther(prisma: PrismaClient, user: { id: string }, submissionId: string) {
  const lock = await activeLock(prisma, submissionId)
  return lock && lock.userId !== user.id ? lock : null
}

export function lockMessage(lock: { user: { firstName: string | null; lastName: string | null; email: string }; expiresAt: Date }) {
  return `${holderName(lock.user)} has checked this file out (until ${lock.expiresAt.toISOString().slice(11, 16)} UTC unless they renew it). Try again when they have checked it back in.`
}

export async function assertNotLockedByOther(prisma: PrismaClient, user: { id: string }, submissionId: string) {
  const lock = await lockedByOther(prisma, user, submissionId)
  if (lock) throw new TRPCError({ code: 'CONFLICT', message: lockMessage(lock) })
}

/** Check the file out, or renew one's own check-out. ``lockToken``: a WOPI
 *  client's lock string, which must match to renew. */
export async function checkOut(
  prisma: PrismaClient, user: Pick<AuthUser, 'id' | 'tenantId'>, submissionId: string, lockToken?: string | null,
) {
  const current = await activeLock(prisma, submissionId)
  if (current && current.userId !== user.id) throw new TRPCError({ code: 'CONFLICT', message: lockMessage(current) })
  if (current && lockToken && current.lockToken && current.lockToken !== lockToken)
    throw new TRPCError({ code: 'CONFLICT', message: 'The file is checked out in another editor window.' })
  const expiresAt = new Date(Date.now() + LOCK_TTL_MS)
  return prisma.fileLock.upsert({
    where: { submissionId_fileKind: { submissionId, fileKind: FILE } },
    create: { tenantId: user.tenantId, submissionId, fileKind: FILE, userId: user.id, lockToken: lockToken ?? null, expiresAt },
    update: { userId: user.id, lockToken: lockToken ?? current?.lockToken ?? null, expiresAt, ...(current ? {} : { acquiredAt: new Date() }) },
  })
}

/** Check the file back in. Supervisors may release someone else's. */
export async function checkIn(prisma: PrismaClient, user: Pick<AuthUser, 'id' | 'role'>, submissionId: string, opts: { force?: boolean } = {}) {
  const current = await activeLock(prisma, submissionId)
  if (!current) return { released: false }
  if (current.userId !== user.id && !opts.force)
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Only the person who checked the file out can check it back in.' })
  await prisma.fileLock.delete({ where: { id: current.id } })
  return { released: true }
}

// ── Saving a version ────────────────────────────────────

export type SaveSource = 'upload' | 'editor' | 'restore'

export type SaveInput = {
  submissionId: string
  key: string
  size: number
  format: string
  actor: { id: string; role: UserRole }
  /** The work's author, or an author role: their saves in production wait
   *  for approval. */
  authorSide: boolean
  source: SaveSource
  /** The version an editor session started from. */
  baseVersionId?: string | null
  restoredFromId?: string | null
}

export type SaveResult = {
  manuscript: { id: string; version: number }
  latest: boolean
  conflict: boolean
  pendingApproval: boolean
}

export async function saveVersion(prisma: PrismaClient, queues: Queues, input: SaveInput): Promise<SaveResult> {
  const sub = await prisma.submission.findUniqueOrThrow({
    where: { id: input.submissionId },
    select: { id: true, tenantId: true, title: true, status: true, workflowKey: true, publicationId: true },
  })
  const latest = await prisma.manuscript.findFirst({ where: { submissionId: sub.id, isLatest: true } })
  const lock = await activeLock(prisma, sub.id)
  // The same editing session saving again: its own last save is the latest.
  const continuation = !!latest && !!input.baseVersionId && latest.baseVersionId === input.baseVersionId
    && latest.source === 'editor' && latest.uploadedById === input.actor.id
  const stale = !!input.baseVersionId && !!latest && latest.id !== input.baseVersionId && !continuation
  const lockedOut = !!lock && lock.userId !== input.actor.id
  const conflict = stale || lockedOut
  const phase = stageOf(workflowFor(sub.workflowKey), sub.status)?.phase
  const pendingApproval = !conflict && uploadNeedsApproval(input.actor.role, input.authorSide, phase)
  const becomesLatest = !conflict && !pendingApproval

  const data = {
    submissionId: sub.id, format: input.format as never, minioPath: `s3://pubflow-files/${input.key}`, minioKey: input.key,
    fileSizeBytes: input.size, uploadedById: input.actor.id, savedByRole: input.actor.role, source: input.source,
    stage: sub.status, baseVersionId: continuation ? latest!.id : input.baseVersionId ?? null,
    restoredFromId: input.restoredFromId ?? null,
  }
  const manuscript = await prisma.$transaction(async (tx) => {
    if (!becomesLatest) {
      return tx.manuscript.create({
        data: { ...data, version: 0, isLatest: false, conflict, ...(pendingApproval ? { approvalStatus: 'PENDING' as const } : {}) },
        select: { id: true, version: true },
      })
    }
    const { _max } = await tx.manuscript.aggregate({ where: { submissionId: sub.id }, _max: { version: true } })
    await tx.manuscript.updateMany({ where: { submissionId: sub.id, isLatest: true }, data: { isLatest: false } })
    return tx.manuscript.create({ data: { ...data, version: (_max.version ?? 0) + 1, isLatest: true }, select: { id: true, version: true } })
  })

  const how = input.source === 'restore' ? 'Restored an earlier version' : input.source === 'editor' ? 'Saved in the editor' : 'Uploaded a new version'
  const note = conflict
    ? `${how}, kept separately: ${lockedOut ? 'someone else had the file checked out' : 'someone else had saved a newer version meanwhile'}. Compare the two to bring the changes together.`
    : pendingApproval
      ? `${how}; waiting for the production editor or publisher manager to approve it`
      : `${how} (version ${manuscript.version})`
  await prisma.workflowLog.create({
    data: { submissionId: sub.id, fromStatus: sub.status, toStatus: sub.status, performedBy: input.actor.id, note },
  })
  if (becomesLatest) await onNewLatest(prisma, queues, sub, input.actor.id)
  return { manuscript, latest: becomesLatest, conflict, pendingApproval }
}

/** What a new latest version sets off at this stage. Never throws. */
export async function onNewLatest(
  prisma: PrismaClient, queues: Queues,
  sub: { id: string; status: string; workflowKey: string | null }, actorId: string | null,
): Promise<void> {
  try {
    const key = sub.workflowKey ?? 'journal-article'
    // From artwork on, the master is made from the manuscript: rebuild it
    // (which validates it) and regenerate the drafts.
    // Only once a master exists: until typesetting starts there is none.
    if (masterKindFor(key) && masterKindFor(key) !== 'assembled' && mastersOpenAt(key, sub.status) && (await hasMaster(prisma, sub.id))) {
      await queueMasterBuild(prisma, queues, sub.id, {
        action: 'build', generate: MASTER_OUTPUTS, createdById: actorId, note: 'Rebuilt from a new manuscript version',
      })
    }
    // In review, a double-blind journal needs the new version's blind copy.
    if (stageOf(workflowFor(sub.workflowKey), sub.status)?.phase === 'editorial')
      await prepareBlindCopyForLatest(prisma, queues, sub.id)
  } catch (err) {
    console.error(`[file-service] checks after a new version of ${sub.id} failed:`, err)
  }
}

/** The publisher's in-house production approvers for a work: production
 *  editors (not vendors) and the managers of its publisher, else the
 *  editor-in-chief. Leaves out `exceptId`. */
export async function productionApprovers(
  prisma: PrismaClient,
  sub: { tenantId: string; publicationId: string },
  exceptId: string,
): Promise<Array<{ email: string }>> {
  const pub = await prisma.publication.findUnique({ where: { id: sub.publicationId }, select: { publisherId: true } })
  const people = await prisma.user.findMany({
    where: {
      tenantId: sub.tenantId, status: 'ACTIVE', id: { not: exceptId },
      OR: [
        { role: 'PRODUCTION_EDITOR', vendorId: null },
        ...(pub?.publisherId ? [{ role: 'PUBLISHER_MANAGER' as const, roleAssignments: { some: { publisherId: pub.publisherId } } }] : []),
      ],
    },
    select: { email: true },
  })
  if (people.length) return people
  return prisma.user.findMany({
    where: { tenantId: sub.tenantId, status: 'ACTIVE', role: 'EDITOR_IN_CHIEF', id: { not: exceptId } }, select: { email: true },
  })
}

/** Tell the people who approve a new manuscript in production: production
 *  editors (not vendors) and the managers of the work's publisher, else
 *  the editor-in-chief. */
export async function notifyApprovers(
  prisma: PrismaClient, queues: Queues,
  sub: { id: string; tenantId: string; title: string; status: string; publicationId: string },
  uploader: Pick<AuthUser, 'id' | 'email' | 'firstName' | 'lastName'>,
) {
  const people = await productionApprovers(prisma, sub, uploader.id)
  if (!people.length) return
  await queues[QUEUES.NOTIFICATION].add('manuscript-version-proposed', {
    type: 'NOTIFICATION', to: people.map(p => p.email), template: 'MANUSCRIPT_VERSION_PROPOSED',
    data: {
      submissionId: sub.id, title: sub.title, stage: sub.status,
      uploaderName: [uploader.firstName, uploader.lastName].filter(Boolean).join(' ') || uploader.email,
    },
  })
}

// ── Comparing versions ──────────────────────────────────

/** One file from a ZIP container (a .docx or .odt), or null. */
export function zipEntry(zip: Buffer, name: string): Buffer | null {
  // End of central directory: the last 22+ bytes.
  let eocd = -1
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 65_557); i--) {
    if (zip.readUInt32LE(i) === 0x06054b50) { eocd = i; break }
  }
  if (eocd < 0) return null
  const count = zip.readUInt16LE(eocd + 10)
  let p = zip.readUInt32LE(eocd + 16)
  for (let n = 0; n < count && p + 46 <= zip.length; n++) {
    if (zip.readUInt32LE(p) !== 0x02014b50) return null
    const method = zip.readUInt16LE(p + 10)
    const compressed = zip.readUInt32LE(p + 20)
    const nameLen = zip.readUInt16LE(p + 28), extraLen = zip.readUInt16LE(p + 30), commentLen = zip.readUInt16LE(p + 32)
    const local = zip.readUInt32LE(p + 42)
    const entry = zip.subarray(p + 46, p + 46 + nameLen).toString('utf-8')
    if (entry === name) {
      const lNameLen = zip.readUInt16LE(local + 26), lExtraLen = zip.readUInt16LE(local + 28)
      const start = local + 30 + lNameLen + lExtraLen
      const data = zip.subarray(start, start + compressed)
      if (method === 0) return Buffer.from(data)
      if (method === 8) return inflateRawSync(data, { maxOutputLength: 200 * 1024 * 1024 })
      return null
    }
    p += 46 + nameLen + extraLen + commentLen
  }
  return null
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }
const decode = (s: string) => s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e: string) =>
  e[0] === '#' ? String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)) : ENTITIES[e] ?? m)

/** The text of a manuscript, one entry per paragraph; null when the format
 *  has no readable text here (PDF, RTF, ZIP bundles). */
export function paragraphs(file: Buffer, format: string): string[] | null {
  const clean = (parts: string[]) => parts.map(t => t.replace(/\s+/g, ' ').trim()).filter(Boolean)
  if (format === 'DOCX') {
    const xml = zipEntry(file, 'word/document.xml')?.toString('utf-8')
    if (xml == null) return null
    return clean(xml.split(/<\/w:p>/).map(p => decode([...p.matchAll(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>/g)].map(m => m[1]).join(''))))
  }
  if (format === 'ODT') {
    const xml = zipEntry(file, 'content.xml')?.toString('utf-8')
    if (xml == null) return null
    return clean(xml.split(/<\/text:(?:p|h)>/).map(p => decode(p.replace(/<text:(?:s|tab|line-break)\b[^>]*\/>/g, ' ').replace(/<[^>]+>/g, ''))))
  }
  if (format === 'MARKDOWN' || format === 'LATEX') return clean(file.toString('utf-8').split(/\n\s*\n/))
  return null
}

export type DiffPart = { op: 'same' | 'added' | 'removed'; text: string }

/** Paragraph by paragraph: what was removed from ``a`` and added in ``b``. */
export function diffParagraphs(a: string[], b: string[]): DiffPart[] {
  // Common start and end first: most saves change little.
  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start++
  let endA = a.length, endB = b.length
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB-- }
  const midA = a.slice(start, endA), midB = b.slice(start, endB)
  const out: DiffPart[] = a.slice(0, start).map(text => ({ op: 'same' as const, text }))
  if (midA.length * midB.length > 4_000_000) {
    // Too large to align: everything in between counts as replaced.
    out.push(...midA.map(text => ({ op: 'removed' as const, text })), ...midB.map(text => ({ op: 'added' as const, text })))
  } else {
    // Longest common subsequence of the middle.
    const n = midA.length, m = midB.length
    const lcs = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1))
    for (let i = n - 1; i >= 0; i--)
      for (let j = m - 1; j >= 0; j--)
        lcs[i]![j] = midA[i] === midB[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!)
    let i = 0, j = 0
    while (i < n && j < m) {
      if (midA[i] === midB[j]) { out.push({ op: 'same', text: midA[i]! }); i++; j++ }
      else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) out.push({ op: 'removed', text: midA[i++]! })
      else out.push({ op: 'added', text: midB[j++]! })
    }
    while (i < n) out.push({ op: 'removed', text: midA[i++]! })
    while (j < m) out.push({ op: 'added', text: midB[j++]! })
  }
  out.push(...a.slice(endA).map(text => ({ op: 'same' as const, text })))
  return out
}

export const diffStats = (parts: DiffPart[]) => ({
  added: parts.filter(p => p.op === 'added').length,
  removed: parts.filter(p => p.op === 'removed').length,
  unchanged: parts.filter(p => p.op === 'same').length,
})
