// Editing a manuscript in an online editor (W2): a WOPI host for any WOPI
// client (Collabora Online, Microsoft's protocol), and the OnlyOffice
// Document Server's save callback. Both save through the file service
// (lib/file-service.ts): every save is a new version, none overwrites
// someone else's newer work, check-outs are honoured, and from production on
// the author's side only proposes a version for approval.
//
// WOPI: the file id is the work (its manuscript), so a client always opens
// the latest version. The access token (file.wopiAccess) names the person,
// the work, and the version their session started from; it is signed and
// short-lived. What they may do comes from the permission matrix (W19).
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import fp from 'fastify-plugin'
import { createHmac, timingSafeEqual } from 'crypto'
import { isAuthorRole, type AuthUser, type UserRole } from '@pubflow/types'
import { prisma } from '../lib/prisma.js'
import { prismaFor } from '../lib/access-scope.js'
import { requireEnv } from '../lib/env.js'
import { canAccessManuscript } from '../lib/submission-access.js'
import { isBlindReviewer } from '../lib/blind-review.js'
import { auditEvent } from '../lib/audit.js'
import { MinioStorage } from '../plugins/minio.js'
import type {} from '../plugins/bull.js' // app.queues
import { activeLock, checkIn, checkOut, lockedByOther, notifyApprovers, saveVersion } from '../lib/file-service.js'
import { manuscriptAccess } from '../routers/submission.js'

function verifyJwt(token: string, secret: string): boolean {
  const parts = token.split('.')
  if (parts.length !== 3) return false
  try {
    const expected = createHmac('sha256', secret)
      .update(`${parts[0]}.${parts[1]}`)
      .digest('base64url')
    return timingSafeEqual(Buffer.from(expected), Buffer.from(parts[2]))
  } catch {
    return false
  }
}

// ── WOPI access tokens ──────────────────────────────────

export const WOPI_TOKEN_TTL_MS = 10 * 60 * 60 * 1000
type WopiClaims = { u: string; t: string; s: string; b: string | null; exp: number }

// Derived from the OnlyOffice secret so there is no second secret to keep
// in step across environments; distinct, so neither token passes as the other.
const wopiKey = () => createHmac('sha256', requireEnv('ONLYOFFICE_JWT_SECRET')).update('pubflow-wopi-access-token').digest()

export function signWopiToken(claims: Omit<WopiClaims, 'exp'>, ttlMs = WOPI_TOKEN_TTL_MS): { token: string; expires: number } {
  const exp = Date.now() + ttlMs
  const body = Buffer.from(JSON.stringify({ ...claims, exp })).toString('base64url')
  const sig = createHmac('sha256', wopiKey()).update(body).digest('base64url')
  return { token: `${body}.${sig}`, expires: exp }
}

export function verifyWopiToken(token: string): WopiClaims | null {
  const [body, sig] = token.split('.')
  if (!body || !sig) return null
  const expected = createHmac('sha256', wopiKey()).update(body).digest('base64url')
  if (expected.length !== sig.length || !timingSafeEqual(Buffer.from(expected), Buffer.from(sig))) return null
  try {
    const claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf-8')) as WopiClaims
    return claims.exp > Date.now() ? claims : null
  } catch {
    return null
  }
}

const userSelect = { id: true, tenantId: true, keycloakId: true, email: true, firstName: true, lastName: true, orcid: true, role: true, vendorId: true, status: true } as const

type WopiContext = {
  user: AuthUser
  sub: { id: string; tenantId: string; title: string; status: string; workflowKey: string | null; authorId: string; publicationId: string }
  baseVersionId: string | null
}

/** Who is asking about which work, from the access token; null if the
 *  token is bad or they may not see the work. */
async function wopiContext(req: FastifyRequest, fileId: string): Promise<WopiContext | null> {
  const token = (req.query as { access_token?: string }).access_token
  const claims = token ? verifyWopiToken(token) : null
  if (!claims || claims.s !== fileId) return null
  const row = await prisma.user.findFirst({ where: { id: claims.u, tenantId: claims.t, status: 'ACTIVE' }, select: userSelect })
  if (!row) return null
  const { status: _status, ...user } = row
  const authUser = user as unknown as AuthUser
  // Vendor staff, guest editors and book roles: the same limits as the API.
  const db = await prismaFor(prisma, authUser)
  const sub = await db.submission.findFirst({
    where: { id: fileId, tenantId: authUser.tenantId },
    select: { id: true, tenantId: true, title: true, status: true, workflowKey: true, authorId: true, publicationId: true },
  })
  if (!sub || !(await canAccessManuscript(prisma, authUser, sub))) return null
  // Double-blind reviewers get the anonymized copy, never this file.
  if (await isBlindReviewer(prisma, authUser, sub)) return null
  return { user: authUser, sub, baseVersionId: claims.b }
}

const latestOf = (submissionId: string) => prisma.manuscript.findFirst({ where: { submissionId, isLatest: true } })

const MIME: Record<string, string> = {
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  odt:  'application/vnd.oasis.opendocument.text',
  rtf:  'application/rtf',
  txt:  'text/plain',
  pdf:  'application/pdf',
}

export const wopiRoutes = fp(async (app: FastifyInstance) => {
  // Raw body parser for WOPI PutFile (sends binary, not multipart)
  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer' }, (_req, body, done) => {
    done(null, body)
  })

  const notFound = (reply: FastifyReply) => reply.code(404).send({ error: 'Not found' })
  /** WOPI's lock conflict: 409 with the lock in force. */
  const lockConflict = (reply: FastifyReply, current: string | null) =>
    reply.code(409).header('X-WOPI-Lock', current ?? '').send()

  /** GET /wopi/files/:fileId — CheckFileInfo */
  app.get<{ Params: { fileId: string } }>('/wopi/files/:fileId', async (req, reply) => {
    const ctx = await wopiContext(req, req.params.fileId)
    if (!ctx) return notFound(reply)
    const ms = await latestOf(ctx.sub.id)
    if (!ms) return notFound(reply)
    const canWrite = (await manuscriptAccess(prisma, ctx.user, ctx.sub)) === 'edit' && !(await lockedByOther(prisma, ctx.user, ctx.sub.id))
    return {
      BaseFileName:     ms.minioKey.split('/').pop(),
      Size:             ms.fileSizeBytes,
      Version:          String(ms.version),
      OwnerId:          ctx.sub.authorId,
      UserId:           ctx.user.id,
      UserFriendlyName: [ctx.user.firstName, ctx.user.lastName].filter(Boolean).join(' ') || ctx.user.email,
      LastModifiedTime: ms.uploadedAt.toISOString(),
      UserCanWrite:     canWrite,
      ReadOnly:         !canWrite,
      UserCanRename:    false,
      UserCanNotWriteRelative: true,
      SupportsUpdate:   true,
      SupportsLocks:    true,
      SupportsGetLock:  true,
      SupportsDeleteFile: false,
    }
  })

  /** GET /wopi/files/:fileId/contents — GetFile (the latest version) */
  app.get<{ Params: { fileId: string } }>('/wopi/files/:fileId/contents', async (req, reply) => {
    const ctx = await wopiContext(req, req.params.fileId)
    if (!ctx) return notFound(reply)
    const ms = await latestOf(ctx.sub.id)
    if (!ms) return notFound(reply)
    const stream = await app.minio.getFileStream(ms.minioKey)
    reply.type('application/octet-stream')
    reply.header('X-WOPI-ItemVersion', String(ms.version))
    return reply.send(stream)
  })

  /** POST /wopi/files/:fileId — LOCK, GET_LOCK, REFRESH_LOCK, UNLOCK */
  app.post<{ Params: { fileId: string } }>('/wopi/files/:fileId', async (req, reply) => {
    const ctx = await wopiContext(req, req.params.fileId)
    if (!ctx) return notFound(reply)
    const override = String(req.headers['x-wopi-override'] ?? '').toUpperCase()
    const lockId = req.headers['x-wopi-lock'] as string | undefined
    const current = await activeLock(prisma, ctx.sub.id)
    const mine = !!current && current.userId === ctx.user.id
    const currentLock = current ? current.lockToken ?? `pubflow:${current.userId}` : null

    if (override === 'GET_LOCK') return reply.header('X-WOPI-Lock', currentLock ?? '').send()
    if (!lockId) return reply.code(400).send({ error: 'X-WOPI-Lock is required' })
    if (override === 'LOCK' || override === 'REFRESH_LOCK') {
      if ((await manuscriptAccess(prisma, ctx.user, ctx.sub)) !== 'edit') return reply.code(403).send()
      const oldLock = req.headers['x-wopi-oldlock'] as string | undefined
      if (current && !(mine && (current.lockToken === lockId || current.lockToken === oldLock || !current.lockToken)))
        return lockConflict(reply, currentLock)
      if (override === 'REFRESH_LOCK' && !current) return lockConflict(reply, null)
      await checkOut(prisma, ctx.user, ctx.sub.id, lockId)
      return reply.send()
    }
    if (override === 'UNLOCK') {
      if (!current || !mine || (current.lockToken && current.lockToken !== lockId)) return lockConflict(reply, currentLock)
      await checkIn(prisma, ctx.user, ctx.sub.id)
      return reply.send()
    }
    return reply.code(501).send()
  })

  /** POST /wopi/files/:fileId/contents — PutFile: a new version. */
  app.post<{ Params: { fileId: string } }>('/wopi/files/:fileId/contents', async (req, reply) => {
    const ctx = await wopiContext(req, req.params.fileId)
    if (!ctx) return notFound(reply)
    if ((await manuscriptAccess(prisma, ctx.user, ctx.sub)) !== 'edit') return reply.code(403).send()
    const lockId = req.headers['x-wopi-lock'] as string | undefined
    const current = await activeLock(prisma, ctx.sub.id)
    // Saving needs the lock the client holds; anyone else's lock refuses it.
    if (current && (current.userId !== ctx.user.id || (current.lockToken && current.lockToken !== lockId)))
      return lockConflict(reply, current.lockToken ?? `pubflow:${current.userId}`)
    const base = await latestOf(ctx.sub.id)
    if (!base) return notFound(reply)
    const body = req.body as Buffer
    const name = base.minioKey.split('/').pop() ?? 'manuscript.docx'
    const key = MinioStorage.siblingKey(base.minioKey, `edit-${Date.now()}-${name}`)
    await app.minio.putObject(key, body, MIME[name.split('.').pop() ?? ''] ?? 'application/octet-stream')
    const saved = await saveVersion(prisma, app.queues, {
      submissionId: ctx.sub.id, key, size: body.length, format: base.format,
      actor: { id: ctx.user.id, role: ctx.user.role }, authorSide: ctx.sub.authorId === ctx.user.id || isAuthorRole(ctx.user.role),
      source: 'editor', baseVersionId: ctx.baseVersionId ?? base.id,
    })
    if (saved.pendingApproval) await notifyApprovers(prisma, app.queues, ctx.sub, ctx.user).catch(() => {})
    await auditEvent({
      submissionId: ctx.sub.id, action: 'manuscript.saveFromEditor', userId: ctx.user.id, tool: 'wopi',
      ids: { resultId: saved.manuscript.id }, details: { latest: saved.latest, conflict: saved.conflict, pending: saved.pendingApproval },
    })
    return reply.header('X-WOPI-ItemVersion', String(saved.manuscript.version)).send()
  })

  /**
   * POST /wopi/callback/:submissionId — OnlyOffice Document Server callback
   *
   * Called by OnlyOffice when:
   *   status 2 = document saved (all editors closed with changes)
   *   status 6 = forced save completed
   *
   * Always responds { error: 0 } to avoid OnlyOffice retry loops.
   */
  app.post<{ Params: { submissionId: string } }>(
    '/wopi/callback/:submissionId',
    async (req, reply) => {
      const { submissionId } = req.params as { submissionId: string }

      // Verify OnlyOffice JWT. The Document Server sends it in the header
      // configured by JWT_HEADER (AuthorizationJwt — renamed so MinIO
      // presigned downloads don't see two auth mechanisms at once).
      // The header — and its verification — are ALWAYS required, not merely
      // checked when present: an attacker who simply omits the header used to
      // skip verification entirely and overwrite any manuscript unchallenged.
      const authHeader = (req.headers['authorizationjwt'] ?? req.headers['authorization']) as string | undefined
      // No fallback secret: falling back to a well-known default would let
      // anyone forge a callback that overwrites a manuscript. If the secret
      // isn't configured we cannot verify authenticity, so fail closed.
      let jwtSecret: string
      try {
        jwtSecret = requireEnv('ONLYOFFICE_JWT_SECRET')
      } catch {
        app.log.error({ submissionId }, 'OnlyOffice callback: ONLYOFFICE_JWT_SECRET not configured — rejecting unverifiable request')
        return reply.code(500).send({ error: 1 })
      }
      if (!authHeader) {
        app.log.warn({ submissionId }, 'OnlyOffice callback: missing signature header')
        return reply.code(403).send({ error: 1 })
      }
      const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : authHeader
      if (!verifyJwt(token, jwtSecret)) {
        app.log.warn({ submissionId }, 'OnlyOffice callback JWT verification failed')
        return reply.code(403).send({ error: 1 })
      }

      const body = req.body as {
        status: number
        url?: string
        key?: string
        users?: string[]
        notmodified?: boolean
      }

      app.log.info({ submissionId, status: body.status }, 'OnlyOffice callback received')

      // status 2 = ready to save; status 6 = forced save
      if ((body.status === 2 || body.status === 6) && body.url) {
        try {
          // Rewrite the OnlyOffice-internal URL to use the externally accessible URL
          // so the API (running on host) can fetch the saved document.
          const ooExternalUrl = process.env.ONLYOFFICE_URL ?? 'http://localhost:8081'
          const saved  = new URL(body.url)
          const extern = new URL(ooExternalUrl)
          saved.hostname = extern.hostname
          saved.port     = extern.port
          saved.protocol = extern.protocol

          const res = await fetch(saved.toString())
          if (!res.ok) throw new Error(`Failed to fetch saved document from OnlyOffice: ${res.status}`)
          const fileBuffer = Buffer.from(await res.arrayBuffer())

          // The version that was open (the document key is its id without
          // dashes): the new version's base. A save from a version that is
          // no longer the latest is kept separately, never over the latest.
          const versions = await prisma.manuscript.findMany({
            where: { submissionId },
            orderBy: [{ isLatest: 'desc' }, { uploadedAt: 'desc' }],
          })
          const base = body.key ? versions.find(m => m.id.replace(/-/g, '') === body.key) : versions[0]
          if (!base) {
            app.log.warn({ submissionId }, 'Callback: no manuscript found, skipping save')
            return reply.send({ error: 0 })
          }
          const sub = await prisma.submission.findUnique({
            where: { id: base.submissionId },
            select: { id: true, tenantId: true, title: true, status: true, workflowKey: true, authorId: true, publicationId: true },
          })
          if (!sub) return reply.send({ error: 0 })
          // Who edited: OnlyOffice reports the editors' ids (ours, from the
          // editor config). With several, any one of the author's side makes
          // it the author's version.
          const editors = await prisma.user.findMany({
            where: { id: { in: body.users ?? [] }, tenantId: sub.tenantId }, select: { id: true, role: true, email: true, firstName: true, lastName: true },
          })
          const lead = editors[0]
          if (!lead) {
            app.log.warn({ submissionId }, 'Callback: no known editor, skipping save')
            return reply.send({ error: 0 })
          }
          const authorSide = editors.some(e => e.id === sub.authorId || isAuthorRole(e.role))
          const name = base.minioKey.split('/').pop() ?? 'manuscript.docx'
          const key = MinioStorage.siblingKey(base.minioKey, `edit-${Date.now()}-${name}`)
          await app.minio.putObject(key, fileBuffer, MIME[name.split('.').pop() ?? ''] ?? 'application/octet-stream')
          const result = await saveVersion(prisma, app.queues, {
            submissionId: sub.id, key, size: fileBuffer.length, format: base.format,
            actor: { id: lead.id, role: lead.role as UserRole }, authorSide, source: 'editor', baseVersionId: base.id,
          })
          if (result.pendingApproval) await notifyApprovers(prisma, app.queues, sub, lead).catch(() => {})

          app.log.info({ submissionId, bytes: fileBuffer.length, latest: result.latest, conflict: result.conflict }, 'OnlyOffice save stored as a new version')
          await auditEvent({
            submissionId: sub.id, action: 'manuscript.editedInOnlyOffice',
            userId: lead.id, tool: 'onlyoffice',
            ids: { manuscriptId: base.id, resultId: result.manuscript.id },
            details: { version: result.manuscript.version, editors: editors.length, forced: body.status === 6, conflict: result.conflict, pending: result.pendingApproval },
          })
        } catch (err) {
          app.log.error({ err, submissionId }, 'OnlyOffice callback: failed to persist save')
          // Still return {error:0} — returning an error causes OnlyOffice to retry endlessly
        }
      }

      return reply.send({ error: 0 })
    }
  )

  app.log.info('✅ WOPI routes ready')
}, { name: 'wopi' })
