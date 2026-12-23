import { z } from 'zod'
import { TRPCError } from '@trpc/server'
import type { AnyRouter } from '@trpc/server'
import { router, protectedProcedure, editorialProcedure, chiefEditorProcedure, workflowProcedure } from '../trpc/procedures.js'
import { CreateSubmissionSchema, EditorialDecisionSchema,
         SubmissionStatusSchema, SubmissionStatus,
         workflowFor, stageOf, findMove, decisionsAt, movesFrom, MAX_REVISION_ROUNDS, DESK_REJECT_STAGES, decisionOnlyStatuses, startableWorkflows, parentWorkflows, starterDocument,
         type WorkflowAction, type WorkflowDefinition } from '@pubflow/types'
import { MinioStorage } from '../plugins/minio.js'
import type { PrismaClient } from '@pubflow/db'
import {
  QUEUES, PRODUCTION_STATUSES, LICENSE_TYPES, LICENSE_INFO, NO_SUBMISSION_LIST_ROLES, isEditorialStaff, hasMinRole,
  ROLE_RULES, isBookRole, isAuthorRole, isManuscriptApprover, uploadNeedsApproval, type LicenseTypeValue,
  type AuthUser, type Access, atLeast, editorMode, fileAccess,
} from '@pubflow/types'

/** The level the permission matrix gives this person on the work's
 *  manuscript (W19). The caller has checked they may see it. */
export async function manuscriptAccess(
  prisma: PrismaClient, user: AuthUser, sub: { id: string; authorId: string; status: string; workflowKey: string | null },
): Promise<Access> {
  const own = sub.authorId === user.id || (await canCoAuthorEdit(prisma, user, sub))
    // A chapter author's assigned chapter (the scoped client found it).
    || user.role === 'CHAPTER_AUTHOR'
  const level = fileAccess({ role: user.role, status: sub.status, workflowKey: sub.workflowKey, file: 'manuscript', canSee: true, own })
  return user.role === 'PEER_REVIEWER' && atLeast(level, 'comment') ? 'read' : level
}

// Book roles that work on other people's books and never start one (X5).
const NON_WRITING_BOOK_ROLES: readonly string[] = [
  'SERIES_EDITOR', 'CHAPTER_AUTHOR', 'PROJECT_EDITOR', 'INDEXER', 'COVER_DESIGNER', 'RIGHTS_PERMISSIONS_MANAGER', 'ROYALTIES_MANAGER',
]
import { journalProductionSettings } from '../lib/production-scope.js'

// Authors may only choose a licence the journal offers (production setup ›
// Licence & copyright).

// Moves the generic advance can't make, and what to use instead.
const OTHER_PATH: Partial<Record<WorkflowAction, string>> = {
  'publish-issue':     'Publish articles by adding them to an issue and publishing the issue.',
  'withdraw':          'Use the Withdraw submission action instead.',
  'assign-copyeditor': 'Assign a copy editor first (copyEdit.assign) — this transitions the submission for you.',
  'parent-published':  'This is published together with the book it is part of.',
}

/** The workflow a new submission follows (X4). Journals: journal-article,
 *  or special-issue-article for a special issue. Books: the chosen book
 *  workflow. Inside a book or set that holds parts: one its parts follow
 *  (a chapter, an entry, a volume). */
async function workflowForNew(
  prisma: PrismaClient, tenantId: string,
  pub: { id: string; type: string },
  input: { workflowKey?: string; parentId?: string; targetIssueId?: string },
): Promise<string> {
  if (input.parentId) {
    const parent = await prisma.submission.findFirst({
      where: { id: input.parentId, tenantId, publicationId: pub.id },
      select: { workflowKey: true, status: true },
    })
    const parts = parent && workflowFor(parent.workflowKey).children
    if (!parent || !parts)
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'Parts can only be added to an edited volume, reference work or multi-volume set of this book list' })
    if (parent.status !== parts.waitAt)
      throw new TRPCError({ code: 'BAD_REQUEST', message: `This book is not taking ${parts.plural} at the moment` })
    const key = input.workflowKey ?? parts.workflows[0]
    if (!(parts.workflows as readonly string[]).includes(key))
      throw new TRPCError({ code: 'BAD_REQUEST', message: `${/^[aeiou]/.test(parts.noun) ? 'An' : 'A'} ${parts.noun} here follows one of: ${parts.workflows.map(k => workflowFor(k).name).join(', ')}` })
    return key
  }
  const startable = startableWorkflows(pub.type).map(w => w.key as string)
  if (pub.type === 'BOOK' || pub.type === 'BOOK_SERIES') {
    if (input.targetIssueId) throw new TRPCError({ code: 'BAD_REQUEST', message: 'Books are not published in issues' })
    const key = input.workflowKey ?? 'book'
    if (!startable.includes(key)) throw new TRPCError({ code: 'BAD_REQUEST', message: `A book list can't start a ${key} workflow` })
    return key
  }
  if (input.workflowKey && !startable.includes(input.workflowKey))
    throw new TRPCError({ code: 'BAD_REQUEST', message: `A journal can't start a ${input.workflowKey} workflow` })
  return input.targetIssueId ? 'special-issue-article' : 'journal-article'
}

/** Why a book's parts aren't ready yet; null when every part (rejected and
 *  withdrawn ones aside) is ready. */
async function partsNotReady(prisma: PrismaClient, parentId: string, def: WorkflowDefinition): Promise<string | null> {
  const parts = def.children!
  const rows = await prisma.submission.findMany({
    where: { parentId, status: { notIn: ['REJECTED', 'WITHDRAWN'] } },
    select: { title: true, status: true },
  })
  if (!rows.length) return `There are no ${parts.plural} yet.`
  const waiting = rows.filter(c => !(parts.readyAt as readonly string[]).includes(c.status))
  if (!waiting.length) return null
  const list = waiting.slice(0, 5).map(c => `${c.title} (${c.status.toLowerCase().replace(/_/g, ' ')})`).join(', ')
  return `${waiting.length} ${waiting.length === 1 ? `${parts.noun} is` : `${parts.plural} are`} not ready: ${list}${waiting.length > 5 ? ', …' : ''}.`
}

/** Parts published with their book: ready, not yet published, and their
 *  own ready parts in turn (a set's edited volume and its chapters). */
async function partsToPublish(prisma: PrismaClient, parentId: string, def: WorkflowDefinition): Promise<Array<{ id: string; from: SubmissionStatus }>> {
  if (!def.children) return []
  const ready = def.children.readyAt.filter(st => st !== 'PUBLISHED')
  const rows = await prisma.submission.findMany({ where: { parentId, status: { in: ready } }, select: { id: true, status: true, workflowKey: true } })
  const out: Array<{ id: string; from: SubmissionStatus }> = []
  for (const r of rows) {
    out.push({ id: r.id, from: r.status })
    out.push(...await partsToPublish(prisma, r.id, workflowFor(r.workflowKey)))
  }
  return out
}
const noList = (role: string) => (NO_SUBMISSION_LIST_ROLES as readonly string[]).includes(role)

/** A special issue the author may submit to: open, same journal. */
async function assertSubmittableIssue(prisma: PrismaClient, publicationId: string, issueId: string) {
  const issue = await prisma.issue.findFirst({
    where: { id: issueId, publicationId, isSpecial: true, acceptingSubmissions: true },
    select: { submissionDeadline: true },
  })
  if (!issue) throw new TRPCError({ code: 'BAD_REQUEST', message: 'That special issue is not open for submissions' })
  if (issue.submissionDeadline && issue.submissionDeadline < new Date())
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'The deadline for that special issue has passed' })
}

async function assertLicenceOffered(prisma: PrismaClient, tenantId: string, publicationId: string, licence: LicenseTypeValue) {
  const { settings } = await journalProductionSettings(prisma, tenantId, publicationId)
  if (!settings.licence.allowed.includes(licence))
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: `This journal doesn't publish under ${LICENSE_INFO[licence].label}. Choose one of: ${settings.licence.allowed.map(l => LICENSE_INFO[l].label).join(', ')}.`,
    })
}
import { dispatchStageBots } from '../lib/bot-dispatch.js'
import { starterParagraphs, starterBodyXml, STARTER_STYLES_XML, type StarterParagraph } from '../lib/starter-docs.js'
import { authorMayWrite, canAccessManuscript, canCoAuthorEdit, coAuthorAccess, isOwnPaper, mayUploadManuscript, reviewsForAuthor } from '../lib/submission-access.js'
import { assertNotLockedByOther, lockedByOther, notifyApprovers, onNewLatest, saveVersion } from '../lib/file-service.js'
import { requireEnv } from '../lib/env.js'
import { authorLogs, seesNoReports } from '../lib/author-view.js'
import { checkManuscript, minioReader, type ManuscriptKind } from '../lib/file-inspect.js'
import { isProofApproved, assertReadyForProof, unappliedCorrections } from '../lib/proof-gates.js'
import {
  isBlindReviewer, blindCopyKeyOrThrow, redactForBlindReviewer, safeManuscript, requestBlindCopy,
} from '../lib/blind-review.js'

const STATUS_WORDS: Record<string, string> = {
  PENDING: 'not reviewed yet', PROCESSING: 'still being checked',
  NEEDS_REVISION: 'needs revision', REJECTED: 'rejected',
}
import { createHmac, randomUUID } from 'crypto'
import { Client as MinioClient } from 'minio'

// ── Minimal DOCX generator (no external dependencies) ─────────────────────────
// A DOCX is a ZIP (STORE, no compression) containing 4 XML files.
// We build the ZIP binary from scratch using CRC-32 + local/central headers.

function _crc32(buf: Buffer): number {
  const t: number[] = []
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1
    t[n] = c
  }
  let crc = 0xFFFFFFFF
  for (const b of buf) crc = (crc >>> 8) ^ t[(crc ^ b) & 0xFF]
  return (crc ^ 0xFFFFFFFF) >>> 0
}

function _zipLocal(name: string, data: Buffer): Buffer {
  const n = Buffer.from(name), c = _crc32(data)
  const h = Buffer.alloc(30 + n.length)
  h.writeUInt32LE(0x04034B50,  0); h.writeUInt16LE(20, 4); h.writeUInt16LE(0, 6)
  h.writeUInt16LE(0,           8); h.writeUInt32LE(c, 14)
  h.writeUInt32LE(data.length, 18); h.writeUInt32LE(data.length, 22)
  h.writeUInt16LE(n.length,   26); n.copy(h, 30)
  return Buffer.concat([h, data])
}

function _zipCentral(name: string, data: Buffer, offset: number): Buffer {
  const n = Buffer.from(name), c = _crc32(data)
  const h = Buffer.alloc(46 + n.length)
  h.writeUInt32LE(0x02014B50,  0); h.writeUInt16LE(20, 4); h.writeUInt16LE(20, 6)
  h.writeUInt32LE(c,          16); h.writeUInt32LE(data.length, 20)
  h.writeUInt32LE(data.length, 24); h.writeUInt16LE(n.length, 28)
  h.writeUInt32LE(offset,     42); n.copy(h, 46)
  return h
}

function createBlankDocxBuffer(starter: StarterParagraph[] = []): Buffer {
  // A starter outline (X4) brings heading styles with it; a blank document
  // stays exactly as it always was.
  const styled = starter.length > 0
  const files: Array<[string, Buffer]> = [
    ['[Content_Types].xml', Buffer.from(
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
      (styled ? '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>' : '') +
      '</Types>'
    )],
    ['_rels/.rels', Buffer.from(
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
      '</Relationships>'
    )],
    ['word/document.xml', Buffer.from(
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
      '<w:body>' + (styled ? starterBodyXml(starter) : '<w:p><w:r><w:t xml:space="preserve"> </w:t></w:r></w:p>') +
      '<w:sectPr><w:pgSz w:w="12240" w:h="15840"/>' +
      '<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/>' +
      '</w:sectPr></w:body></w:document>'
    )],
    ['word/_rels/document.xml.rels', Buffer.from(styled
      ? '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
        '</Relationships>'
      : '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>'
    )],
    ...(styled ? [['word/styles.xml', Buffer.from(STARTER_STYLES_XML)] as [string, Buffer]] : []),
  ]

  const locals: Buffer[] = [], centrals: Buffer[] = []
  let off = 0
  for (const [name, data] of files) {
    const l = _zipLocal(name, data)
    centrals.push(_zipCentral(name, data, off))
    locals.push(l)
    off += l.length
  }
  const cdir = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054B50,     0)
  eocd.writeUInt16LE(files.length,   8)
  eocd.writeUInt16LE(files.length,  10)
  eocd.writeUInt32LE(cdir.length,   12)
  eocd.writeUInt32LE(off,           16)
  return Buffer.concat([...locals, cdir, eocd])
}

const FORMAT_TO_FILETYPE: Record<string, string> = {
  DOCX: 'docx', ODT: 'odt', RTF: 'rtf', PDF: 'pdf', MARKDOWN: 'txt',
}

function signJwt(payload: object, secret: string): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url')
  const body   = Buffer.from(JSON.stringify(payload)).toString('base64url')
  const sig    = createHmac('sha256', secret).update(`${header}.${body}`).digest('base64url')
  return `${header}.${body}.${sig}`
}

type ManuscriptFormat = 'DOCX' | 'LATEX' | 'MARKDOWN' | 'ODT' | 'RTF' | 'PDF' | 'ZIP'

// Declared MIME type → stored format + which content check applies.
// Legacy .doc is stored as DOCX (it opens in the editor) but checked as OLE.
const MANUSCRIPT_TYPES: Record<string, { format: ManuscriptFormat; kind: ManuscriptKind }> = {
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': { format: 'DOCX', kind: 'docx' },
  'application/msword':                      { format: 'DOCX', kind: 'doc' },
  'application/vnd.oasis.opendocument.text': { format: 'ODT', kind: 'odt' },
  'application/rtf':                         { format: 'RTF', kind: 'rtf' },
  'text/rtf':                                { format: 'RTF', kind: 'rtf' },
  'application/x-tex':                       { format: 'LATEX', kind: 'latex' },
  'application/x-latex':                     { format: 'LATEX', kind: 'latex' },
  'text/x-tex':                              { format: 'LATEX', kind: 'latex' },
  'text/markdown':                           { format: 'MARKDOWN', kind: 'markdown' },
  'text/x-markdown':                         { format: 'MARKDOWN', kind: 'markdown' },
  'text/plain':                              { format: 'MARKDOWN', kind: 'markdown' },
  'application/pdf':                         { format: 'PDF', kind: 'pdf' },
  'application/zip':                         { format: 'ZIP', kind: 'zip' },
  'application/x-zip-compressed':            { format: 'ZIP', kind: 'zip' },
  'application/x-zip':                       { format: 'ZIP', kind: 'zip' },
  'application/x-7z-compressed':             { format: 'ZIP', kind: '7z' },
}
const ACCEPTED_MANUSCRIPT_FORMATS =
  'Accepted: Word (.docx, .doc), OpenDocument (.odt), Rich Text (.rtf), LaTeX (.tex), Markdown (.md), plain text (.txt), PDF, or a ZIP/7Z archive.'

interface PendingManuscriptUpload {
  submissionId: string; tenantId: string; userId: string
  key: string; format: ManuscriptFormat; kind: ManuscriptKind
}
const pendingUploadKey = (uploadId: string) => `manuscript-upload:${uploadId}`

/** A manuscript version in this tenant whose publication runs double-blind review. */
async function blindCopyManuscript(prisma: PrismaClient, tenantId: string, manuscriptId: string) {
  const ms = await prisma.manuscript.findFirst({
    where: { id: manuscriptId, submission: { tenantId } },
    include: { submission: { select: { status: true, publication: { select: { doubleBlindReview: true } } } } },
  })
  if (!ms) throw new TRPCError({ code: 'NOT_FOUND' })
  if (!ms.submission.publication.doubleBlindReview)
    throw new TRPCError({ code: 'BAD_REQUEST', message: "This journal doesn't use double-blind review." })
  return ms
}

export const submissionRouter = router({

  list: protectedProcedure
    .input(z.object({
      status: SubmissionStatusSchema.optional(),
      // For a tab like Editorial's "Incoming" (SUBMITTED + DESK_REVIEW) that
      // spans more than one status — filtering by a single `status` can't
      // express that, and filtering client-side on an already-paginated
      // page silently lost submissions sitting on a later page (fewer than
      // `limit` matches could show up per page, or none, while more existed
      // further in). Filtering by the whole set here, before pagination, is
      // what actually fixes that instead of just hiding it better.
      statuses: z.array(SubmissionStatusSchema).optional(),
      publicationId: z.string().uuid().optional(),
      page:  z.number().min(1).default(1),
      limit: z.number().min(1).max(100).default(20),
    }))
    .query(async ({ ctx, input }) => {
      const { user, prisma } = ctx
      const where: Record<string, unknown> = { tenantId: user.tenantId }
      if (input.status)             where['status'] = input.status
      else if (input.statuses?.length) where['status'] = { in: input.statuses }
      if (input.publicationId) where['publicationId'] = input.publicationId
      // Finance, marketing, board and readers have their own pages and
      // never browse unpublished submissions.
      if (noList(user.role)) return { submissions: [], total: 0, page: input.page, limit: input.limit }
      // Own papers only: co-authored ones have their own page (coauthor.mine),
      // and submission.byId refuses them.
      if (['AUTHOR', 'CO_AUTHOR'].includes(user.role)) where['authorId'] = user.id
      // A reviewer only ever sees the papers they were actually assigned to
      // review — not the whole tenant's submission list, which would also
      // leak other reviewers' identities and every submission's status.
      if (user.role === 'PEER_REVIEWER') where['reviews'] = { some: { reviewerId: user.id } }

      const [submissions, total] = await Promise.all([
        prisma.submission.findMany({
          where,
          include: {
            author:      { select: { id:true, firstName:true, lastName:true, email:true } },
            publication: { select: { id:true, title:true, doubleBlindReview:true } },
            _count:      { select: { reviews:true } },
          },
          orderBy: { createdAt: 'desc' },
          skip:  (input.page - 1) * input.limit,
          take:  input.limit,
        }),
        prisma.submission.count({ where }),
      ])
      // Double-blind: reviewers don't learn who wrote the paper.
      const visible = user.role === 'PEER_REVIEWER'
        ? submissions.map(sub => sub.publication.doubleBlindReview ? { ...sub, author: null, authorId: null, coAuthors: [] } : sub)
        : submissions
      return { submissions: visible, total, page: input.page, limit: input.limit }
    }),

  byId: protectedProcedure
    .input(z.object({ id: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      const { user, prisma } = ctx
      const sub = await prisma.submission.findFirst({
        where: { id: input.id, tenantId: user.tenantId },
        include: {
          author:      true,
          publication: true,
          manuscripts: { orderBy: { version: 'desc' } },
          reviews:     { include: { reviewer: { select: { id:true, firstName:true, lastName:true } } } },
          assets:      true,
          outputs:     { orderBy: { createdAt: 'desc' } },
          decisions:   { include: { editor: true }, orderBy: { createdAt: 'desc' } },
          workflowLogs:{ orderBy: { createdAt: 'desc' }, take: 20 },
        },
      })
      if (!sub) throw new TRPCError({ code: 'NOT_FOUND' })
      if (noList(user.role)) throw new TRPCError({ code: 'FORBIDDEN' })
      // Co-authors open the paper here once its author gives them access;
      // otherwise they only see it through coauthor.* (no reviews/decisions).
      const myAccess = sub.authorId === user.id ? null : await coAuthorAccess(prisma, user, sub.id)
      if (['AUTHOR', 'CO_AUTHOR'].includes(user.role) && sub.authorId !== user.id && !myAccess) throw new TRPCError({ code: 'FORBIDDEN' })
      // A royalties manager sees the books and their people, not the files
      // and history of the work (X5).
      if (user.role === 'ROYALTIES_MANAGER')
        return { ...sub, manuscripts: [], reviews: [], assets: [], outputs: [], decisions: [], workflowLogs: [] }

      // Same boundary as submission.list: a reviewer may only open a
      // submission they were actually assigned to review, never any paper
      // in the tenant by guessing/iterating its id.
      const isAssignedReviewer = sub.reviews.some(r => r.reviewerId === user.id)
      if (user.role === 'PEER_REVIEWER' && !isAssignedReviewer) throw new TRPCError({ code: 'FORBIDDEN' })

      // Editorial decisions (accept/reject/revision + the chief editor's own
      // notes) are editor↔author context, not something a reviewer — even
      // one assigned to this paper — should see.
      if (user.role === 'PEER_REVIEWER') {
        return sub.publication.doubleBlindReview
          ? redactForBlindReviewer(sub, user.id)
          : { ...sub, decisions: [], reviews: sub.reviews.filter(r => r.reviewerId === user.id) }
      }
      // Same rule as review.listForSubmission: full reviews (names and
      // confidential notes) are for the editorial office and integrity
      // officers. Authors get finished, anonymous ones after the decision;
      // production staff get none.
      // An editor who wrote the paper is its author here.
      const own = await isOwnPaper(prisma, user, sub)
      if (!own && (isEditorialStaff(user.role) || user.role === 'RESEARCH_INTEGRITY_OFFICER')) return sub
      const reviews = own || myAccess ? reviewsForAuthor(sub.reviews, sub.status) : []
      // The APC report is the submitting author's own invoice.
      return { ...sub, reviews, ...(myAccess ? { myAccess, apcReport: null } : {}) }
    }),

  create: protectedProcedure
    .input(CreateSubmissionSchema)
    .mutation(async ({ ctx, input }) => {
      const { user, prisma } = ctx
      // Book roles that don't write (X5) don't start works; a chapter
      // author writes the chapters they are given.
      if (NON_WRITING_BOOK_ROLES.includes(user.role))
        throw new TRPCError({ code: 'FORBIDDEN', message: `A ${ROLE_RULES[user.role as keyof typeof ROLE_RULES].label.toLowerCase()} does not start submissions` })
      const pub = await prisma.publication.findFirst({
        where: { id: input.publicationId, tenantId: user.tenantId },
      })
      if (!pub) throw new TRPCError({ code: 'NOT_FOUND', message: 'Publication not found' })
      if (input.targetIssueId) await assertSubmittableIssue(prisma, input.publicationId, input.targetIssueId)
      const workflowKey = await workflowForNew(prisma, user.tenantId, pub, input)

      return prisma.submission.create({
        data: {
          tenantId:      user.tenantId,
          publicationId: input.publicationId,
          targetIssueId: input.targetIssueId ?? null,
          workflowKey,
          parentId:      input.parentId ?? null,
          authorId:      user.id,
          title:         input.title,
          abstract:      input.abstract,
          keywords:      input.keywords,
          coAuthors:     input.coAuthors,
          status:        'DRAFT',
          workflowLogs:  { create: { toStatus: 'DRAFT', performedBy: user.id, note: 'Created' } },
        },
        include: { publication: true },
      })
    }),

  // Books of a book list now taking parts (X4): edited volumes taking
  // chapters, reference works taking entries, sets taking volumes.
  openParents: protectedProcedure
    .input(z.object({ publicationId: z.string().uuid() }))
    .query(async ({ ctx, input }): Promise<Array<{ id: string; title: string; kind: string; noun: string; partWorkflows: Array<{ key: string; name: string }> }>> => {
      const parents = parentWorkflows()
      const rows = await ctx.prisma.submission.findMany({
        where: {
          tenantId: ctx.user.tenantId, publicationId: input.publicationId,
          OR: parents.map(w => ({ workflowKey: w.key, status: w.children!.waitAt })),
        },
        select: { id: true, title: true, workflowKey: true },
        orderBy: { title: 'asc' },
      })
      return rows.map(r => {
        const def = workflowFor(r.workflowKey)
        return {
          id: r.id, title: r.title, kind: def.name, noun: def.children!.noun,
          partWorkflows: def.children!.workflows.map(k => ({ key: k, name: workflowFor(k).name })),
        }
      })
    }),

  submit: protectedProcedure
    .input(z.object({
      id: z.string().uuid(),
      // OBS-28: sent with a revision, for the editors and reviewers.
      responseToReviewers: z.string().max(50_000).optional(),
    }))
    .mutation(async ({ ctx, input }) => {
      const { user, prisma, queues } = ctx
      const sub = await prisma.submission.findFirst({
        where: { id: input.id, tenantId: user.tenantId, authorId: user.id },
        include: { manuscripts: { where: { isLatest: true } } },
      })
      if (!sub) throw new TRPCError({ code: 'NOT_FOUND' })

      // The workflow says where submitting leads: for a journal, a first
      // submission goes to SUBMITTED and a resubmission after a revision
      // request to REVISED (which re-enters peer review).
      const move = movesFrom(workflowFor(sub.workflowKey), sub.status, 'submit')[0]
      if (!move)
        throw new TRPCError({ code: 'BAD_REQUEST', message: `Cannot submit from ${sub.status} status` })
      const toStatus = move.to
      if (move.gates?.includes('manuscript') && sub.manuscripts.length === 0)
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Upload a manuscript file first' })
      if (move.gates?.includes('licence')) {
        // Mirrors the LICENSE compliance bot's own "hard completeness gate"
        // (apps/worker/src/processors/compliance.ts) — enforced here too so a
        // submission can't reach editorial review already guaranteed to fail it.
        if (!sub.licenseType || !sub.copyrightAgreedAt)
          throw new TRPCError({ code: 'BAD_REQUEST', message: 'Choose a license and agree to the copyright terms before submitting' })
        // The journal may have narrowed its licences since this draft was made.
        await assertLicenceOffered(prisma, user.tenantId, sub.publicationId, sub.licenseType)
      }
      if (sub.targetIssueId && sub.status === 'DRAFT') await assertSubmittableIssue(prisma, sub.publicationId, sub.targetIssueId)

      const updated = await prisma.submission.update({
        where: { id: input.id },
        data: {
          status: toStatus,
          // The first submission's date stays; a revision has its own.
          submittedAt: sub.submittedAt ?? new Date(),
          ...(sub.status === 'REVISION_REQUIRED' ? {
            revisedAt: new Date(),
            responseToReviewers: input.responseToReviewers?.trim() || null,
          } : {}),
          workflowLogs: { create: {
            fromStatus: sub.status, toStatus, performedBy: user.id,
            ...(sub.status === 'REVISION_REQUIRED' && input.responseToReviewers?.trim()
              ? { note: 'Revision sent with a response to the reviewers' } : {}),
          } },
        },
      })

      // A revision gets its own email (it used to arrive as "New submission").
      await queues[QUEUES.NOTIFICATION].add('submission-received', {
        type: 'NOTIFICATION', to: [], template: sub.status === 'REVISION_REQUIRED' ? 'REVISION_RECEIVED' : 'SUBMISSION_RECEIVED',
        data: { submissionId: sub.id, title: sub.title },
      })
      // And a receipt for the author, who otherwise heard nothing.
      await queues[QUEUES.NOTIFICATION].add('submission-acknowledged', {
        type: 'NOTIFICATION', to: [], template: sub.status === 'REVISION_REQUIRED' ? 'REVISION_ACKNOWLEDGED' : 'SUBMISSION_ACKNOWLEDGED',
        data: { submissionId: sub.id, title: sub.title },
      })

      // Stage bots: intake classifier separates supplementary/graphical-abstract files.
      await dispatchStageBots(prisma, queues, sub.id, toStatus)

      // Ask each co-author to confirm their authorship (first submission only).
      // (Not again when a paper returned to its author before review comes back.)
      if (sub.status === 'DRAFT' && !sub.submittedAt) {
        const emails = [...new Set((Array.isArray(sub.coAuthors) ? sub.coAuthors as Array<{ email?: string }> : [])
          .map(c => (c?.email ?? '').trim().toLowerCase()).filter(e => e && e !== user.email.toLowerCase()))]
        if (emails.length) {
          const pub = await prisma.publication.findUnique({ where: { id: sub.publicationId }, select: { title: true } })
          await queues[QUEUES.NOTIFICATION].add('authorship-confirmation', {
            type: 'NOTIFICATION', to: emails, template: 'AUTHORSHIP_CONFIRMATION',
            data: {
              submissionId: sub.id, title: sub.title, journal: pub?.title ?? '',
              authorName: [user.firstName, user.lastName].filter(Boolean).join(' ') || user.email,
            },
          })
        }
      }

      return updated
    }),

  // Withdraw a submission before acceptance — by its author, or by the
  // editor-in-chief on their behalf (as final as a rejection, so not for
  // editors who can't record decisions). The status existed but nothing could set it.
  // Open peer reviews are cancelled (so reviewers stop being reminded and
  // can't submit), and editors/reviewers are told.
  withdraw: protectedProcedure
    .input(z.object({ id: z.string().uuid(), reason: z.string().trim().max(2000).optional() }))
    .mutation(async ({ ctx, input }) => {
      const { user, prisma, queues } = ctx
      const sub = await prisma.submission.findFirst({
        where: { id: input.id, tenantId: user.tenantId },
        include: { author: { select: { email: true } } },
      })
      if (!sub) throw new TRPCError({ code: 'NOT_FOUND' })
      const byAuthor = sub.authorId === user.id
      if (!byAuthor && !hasMinRole(user.role, 'EDITOR_IN_CHIEF'))
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Only the author or the editor-in-chief can withdraw this submission' })
      if (!findMove(workflowFor(sub.workflowKey), sub.status, 'WITHDRAWN', 'withdraw')) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: ['PUBLISHED', 'REJECTED', 'WITHDRAWN'].includes(sub.status)
            ? `This submission is already ${sub.status.toLowerCase()} and can't be withdrawn.`
            : 'This paper has been accepted and is in production, so it can no longer be withdrawn here. Contact the editorial office.',
        })
      }

      const openReviews = await prisma.review.findMany({
        where: { submissionId: sub.id, status: { in: ['INVITED', 'ACCEPTED', 'IN_PROGRESS', 'OVERDUE'] } },
        select: { id: true, reviewer: { select: { email: true } } },
      })
      const note = `Withdrawn by ${byAuthor ? 'the author' : 'the editorial office'}${input.reason ? `: ${input.reason}` : ''}`
      const updated = await prisma.$transaction(async (tx) => {
        await tx.review.updateMany({
          where: { id: { in: openReviews.map(r => r.id) } },
          data:  { status: 'CANCELLED' },
        })
        return tx.submission.update({
          where: { id: sub.id },
          data: {
            status: 'WITHDRAWN',
            workflowLogs: { create: { fromStatus: sub.status, toStatus: 'WITHDRAWN', performedBy: user.id, note } },
          },
        })
      })

      await dispatchStageBots(prisma, queues, sub.id, 'WITHDRAWN')

      // A draft was never seen by anyone else, so nobody needs telling.
      if (sub.status !== 'DRAFT') {
        const editors = await prisma.user.findMany({
          where: { tenantId: sub.tenantId, role: { in: ['EDITOR_IN_CHIEF', 'SECTION_EDITOR', 'MANAGING_EDITOR'] }, status: 'ACTIVE' },
          select: { email: true },
        })
        const to = new Set([...editors.map(e => e.email), ...openReviews.map(r => r.reviewer.email)])
        if (!byAuthor) to.add(sub.author.email)
        to.delete(user.email)
        if (to.size) {
          await queues[QUEUES.NOTIFICATION].add('submission-withdrawn', {
            type: 'NOTIFICATION', to: [...to], template: 'SUBMISSION_WITHDRAWN',
            data: { submissionId: sub.id, title: sub.title, reason: input.reason || null, byAuthor },
          })
        }
      }
      return updated
    }),

  // Author reopens a SUBMITTED manuscript to rewrite it before editorial review
  // begins. The submitted file is preserved as a version; edits go to a fresh
  // copy, and the author resubmits via the normal submit flow when done.
  reopenForRevision: protectedProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      const { user, prisma, minio } = ctx
      const sub = await prisma.submission.findFirst({
        where: { id: input.id, tenantId: user.tenantId, authorId: user.id },
      })
      if (!sub) throw new TRPCError({ code: 'NOT_FOUND' })
      if (!findMove(workflowFor(sub.workflowKey), sub.status, 'DRAFT', 'reopen'))
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'This submission is already in editorial review and can no longer be reopened. Wait for the editor\'s decision.',
        })

      const latest = await prisma.manuscript.findFirst({
        where: { submissionId: input.id, isLatest: true },
        orderBy: { uploadedAt: 'desc' },
      })

      // Snapshot: copy the submitted file to a new object so the new working
      // version has its own key (and a fresh OnlyOffice document cache slot),
      // while the submitted version stays untouched in the history.
      if (latest) {
        const filename  = latest.minioKey.split('/').pop() ?? 'manuscript.docx'
        // Same folder as the source manuscript — all versions stay together
        const newKey    = MinioStorage.siblingKey(latest.minioKey, filename)
        const buffer    = await minio.download(latest.minioKey)
        await minio.putObject(newKey, buffer)

        await prisma.$transaction([
          prisma.manuscript.updateMany({
            where: { submissionId: input.id, isLatest: true },
            data:  { isLatest: false },
          }),
          prisma.manuscript.create({
            data: {
              submissionId:  input.id,
              format:        latest.format,
              minioPath:     `s3://pubflow-files/${newKey}`,
              minioKey:      newKey,
              fileSizeBytes: latest.fileSizeBytes,
              version:       latest.version + 1,
              isLatest:      true,
              source: 'snapshot', stage: 'REVISION_REQUIRED', uploadedById: user.id, savedByRole: user.role,
            },
          }),
        ])
      }

      return prisma.submission.update({
        where: { id: input.id },
        data: {
          status: 'DRAFT',
          workflowLogs: { create: {
            fromStatus: sub.status, toStatus: 'DRAFT',
            performedBy: user.id, note: 'Reopened by author for revision',
          }},
        },
      })
    }),

  makeDecision: chiefEditorProcedure
    .input(z.object({ submissionId: z.string().uuid() }).merge(EditorialDecisionSchema))
    .mutation(async ({ ctx, input }) => {
      const { user, prisma, queues, minio } = ctx
      const sub = await prisma.submission.findFirst({
        where: { id: input.submissionId, tenantId: user.tenantId },
      })
      if (!sub) throw new TRPCError({ code: 'NOT_FOUND' })

      // The workflow says where each decision leads (a journal article's
      // ACCEPT → ACCEPTED, a book proposal's ACCEPT → CONTRACT).
      const def = workflowFor(sub.workflowKey)
      const nextStatus = def.decisions[input.decision] as SubmissionStatus | undefined

      // A decision is only meaningful while the manuscript is under evaluation.
      // Without this check an editor could re-decide a PUBLISHED article and
      // silently pull it back into production.
      if (!nextStatus || !findMove(def, sub.status, nextStatus, 'decision'))
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: (() => {
            const allowed = decisionsAt(def, sub.status).map(d => d.replace(/_/g, ' ').toLowerCase())
            const here = sub.status.replace(/_/g, ' ').toLowerCase()
            return allowed.length
              ? `At ${here} the decision can only be: ${allowed.join(', ')}.`
              : `No decision can be made while the paper is at ${here}.`
          })(),
        })

      if (input.decision === 'DESK_REJECT' && !DESK_REJECT_STAGES.includes(sub.status))
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'A desk reject is only for a paper not yet sent for review. After review, choose Reject.' })
      if (input.decision === 'REJECT' && def.decisions.DESK_REJECT && DESK_REJECT_STAGES.includes(sub.status))
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Before review, choose Desk reject.' })

      // Revision-round cap: at most 3 author↔reviewer rounds. After the third,
      // the editor must make a final call — accept or reject.
      const isRevisionDecision  = nextStatus === 'REVISION_REQUIRED'
      if (isRevisionDecision && sub.revisionRound >= MAX_REVISION_ROUNDS)
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: `This manuscript has completed ${MAX_REVISION_ROUNDS} revision rounds — the maximum allowed. Please make a final decision: Accept or Reject.`,
        })

      await prisma.$transaction([
        prisma.editorialDecision.create({
          data: { submissionId: input.submissionId, editorId: user.id,
                  decision: input.decision, notes: input.notes },
        }),
        prisma.submission.update({
          where: { id: input.submissionId },
          data: {
            status: nextStatus,
            ...(isRevisionDecision ? { revisionRound: { increment: 1 } } : {}),
            workflowLogs: { create: {
              fromStatus: sub.status, toStatus: nextStatus,
              performedBy: user.id,
              note: `Decision: ${input.decision}` +
                    (isRevisionDecision ? ` (revision round ${sub.revisionRound + 1} of ${MAX_REVISION_ROUNDS})` : ''),
            }},
          },
        }),
      ])

      // Version immutability between rounds: the manuscript the reviewers saw
      // must stay untouched. Snapshot it as a new numbered version so the
      // author's revision edits land on a fresh copy (fresh editor cache key).
      if (isRevisionDecision) {
        try {
          const latest = await prisma.manuscript.findFirst({
            where: { submissionId: input.submissionId, isLatest: true },
            orderBy: { uploadedAt: 'desc' },
          })
          if (latest) {
            const filename = latest.minioKey.split('/').pop() ?? 'manuscript.docx'
            // Same folder as the source manuscript — all versions stay together
            const newKey   = MinioStorage.siblingKey(latest.minioKey, filename)
            const buffer   = await minio.download(latest.minioKey)
            await minio.putObject(newKey, buffer)
            await prisma.$transaction([
              prisma.manuscript.updateMany({
                where: { submissionId: input.submissionId, isLatest: true },
                data:  { isLatest: false },
              }),
              prisma.manuscript.create({
                data: {
                  submissionId:  input.submissionId,
                  format:        latest.format,
                  minioPath:     `s3://pubflow-files/${newKey}`,
                  minioKey:      newKey,
                  fileSizeBytes: latest.fileSizeBytes,
                  version:       latest.version + 1,
                  isLatest:      true,
                  source: 'snapshot', stage: sub.status, uploadedById: user.id, savedByRole: user.role,
                },
              }),
            ])
          }
        } catch (err) {
          // Snapshot failure must not undo the recorded decision; the author
          // can still revise the current version.
          ctx.prisma && console.error(`[makeDecision] version snapshot failed for ${input.submissionId}:`, err)
        }
      }

      // Orchestrator contract: every transition-performing mutation dispatches
      // stage bots for the target status (was missing here — gap fix).
      await dispatchStageBots(prisma, queues, input.submissionId, nextStatus)

      // Always notify author of the decision
      await queues[QUEUES.NOTIFICATION].add('decision', {
        type: 'NOTIFICATION', to: [], template: 'DECISION_MADE',
        // The editor's letter goes with it (it used to say only the decision).
        data: { submissionId: input.submissionId, decision: input.decision, letter: input.notes?.trim() || '' },
      })

      // Send a focused revision-requested notification for revision decisions
      if (nextStatus === 'REVISION_REQUIRED') {
        await queues[QUEUES.NOTIFICATION].add('revision-requested', {
          type: 'NOTIFICATION', to: [], template: 'REVISION_REQUESTED',
          data: { submissionId: input.submissionId, decision: input.decision },
        })
      }

      return { success: true }
    }),

  getUploadUrl: protectedProcedure
    .input(z.object({
      submissionId: z.string().uuid(),
      filename:     z.string(),
      mimeType:     z.string(),
      size:         z.number(),
    }))
    .mutation(async ({ ctx, input }) => {
      const { user, prisma, minio } = ctx
      const sub = await prisma.submission.findFirst({
        where: { id: input.submissionId, tenantId: user.tenantId },
        include: { publication: { select: { title: true, publisher: { select: { name: true } } } } },
      })
      if (!sub) throw new TRPCError({ code: 'NOT_FOUND' })
      // Who may upload a new version at which stage: UPLOAD_RIGHTS (X5).
      if (!(await mayUploadManuscript(prisma, user, sub))) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Not authorized to upload a manuscript for this submission' })
      }
      // Checked out by someone else (W2): they are working on it.
      await assertNotLockedByOther(prisma, user, sub.id)

      const type = MANUSCRIPT_TYPES[input.mimeType]
      if (!type) {
        throw new TRPCError({ code: 'BAD_REQUEST', message: `"${input.filename}" isn't an accepted manuscript format. ${ACCEPTED_MANUSCRIPT_FORMATS}` })
      }
      if (input.size === 0) throw new TRPCError({ code: 'BAD_REQUEST', message: 'The file is empty.' })

      // Folder tree mirrors the editorial hierarchy: tenant/publisher/journal/submission
      const key = MinioStorage.buildKey(user.tenantId, input.submissionId, input.filename, {
        publisher: sub.publication?.publisher?.name,
        journal:   sub.publication?.title,
      })
      const uploadUrl = await minio.getPresignedUrl(key)

      // Only *reserve* the upload here. This used to create the Manuscript
      // row — and demote the current latest version — before a single byte
      // had arrived, so every attempt, including empty or disguised files
      // and abandoned uploads, became the new "latest" (all of them "v1",
      // since no version number was ever set). confirmUpload checks the
      // actual bytes first and only then records the next version.
      const uploadId = randomUUID()
      await ctx.redis.set(pendingUploadKey(uploadId), JSON.stringify({
        submissionId: input.submissionId, tenantId: user.tenantId, userId: user.id,
        key, format: type.format, kind: type.kind,
      } satisfies PendingManuscriptUpload), 'EX', 60 * 60)

      return { uploadId, uploadUrl, key }
    }),

  confirmUpload: protectedProcedure
    .input(z.object({
      submissionId: z.string().uuid(),
      uploadId: z.string().uuid(),
    }))
    .mutation(async ({ ctx, input }) => {
      const { user, prisma, minio, redis } = ctx
      const sub = await prisma.submission.findFirst({
        where: { id: input.submissionId, tenantId: user.tenantId },
      })
      if (!sub) throw new TRPCError({ code: 'NOT_FOUND', message: 'Submission not found' })
      if (!(await mayUploadManuscript(prisma, user, sub))) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Not authorized to confirm an upload for this submission' })
      }

      // The storage key comes from the server-side reservation, never the
      // client — a caller could otherwise point at any object (including
      // another tenant's) and have it recorded as this submission's file.
      const raw = await redis.get(pendingUploadKey(input.uploadId))
      const pending = raw ? JSON.parse(raw) as PendingManuscriptUpload : null
      if (!pending || pending.submissionId !== input.submissionId
          || pending.tenantId !== user.tenantId || pending.userId !== user.id) {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'This upload has expired. Please upload the file again.' })
      }

      let size: number
      try {
        size = (await minio.client.statObject(minio.bucket, pending.key)).size
      } catch {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'File upload verification failed' })
      }

      const verdict = await checkManuscript(minioReader(minio.client, minio.bucket, pending.key, size), pending.kind)
      if (!verdict.ok) {
        await minio.client.removeObject(minio.bucket, pending.key).catch(() => {})
        await redis.del(pendingUploadKey(input.uploadId))
        throw new TRPCError({ code: 'BAD_REQUEST', message: verdict.message })
      }

      // The version store (W2): who, which role, which stage. A save while
      // someone else has the file checked out is kept separately; from
      // production on the author's side proposes a version for approval.
      const saved = await saveVersion(prisma, ctx.queues, {
        submissionId: sub.id, key: pending.key, size, format: pending.format,
        actor: { id: user.id, role: user.role }, authorSide: sub.authorId === user.id || isAuthorRole(user.role),
        source: 'upload',
      })
      await redis.del(pendingUploadKey(input.uploadId))
      if (saved.pendingApproval)
        await notifyApprovers(prisma, ctx.queues, sub, user).catch(err => console.error('[manuscript approval] notify failed:', err))
      if (!saved.latest)
        return { success: true, manuscriptId: saved.manuscript.id, version: null, pendingApproval: saved.pendingApproval, conflict: saved.conflict }
      const ms = saved.manuscript

      // Offer the author the title, abstract, authors… from the file. Never
      // worth failing an upload over.
      if (sub.status === 'DRAFT') {
        try {
          await prisma.submission.update({
            where: { id: sub.id },
            data:  { extractedMetadata: { status: 'pending', queuedAt: new Date().toISOString() } },
          })
          await ctx.queues[QUEUES.INTAKE].add('metadata', { type: 'METADATA', submissionId: sub.id, manuscriptId: ms.id })
        } catch (err) {
          console.error(`[metadata] Could not queue for ${sub.id}:`, err)
        }
      }

      // No Pandoc "normalisation" job any more: its DOCX output was never
      // read by anything, but every upload produced an Output row (cluttering
      // the Typesetting page, failing outright for PDF/RTF/ZIP) and a
      // "Typesetting – Pandoc conversion" entry in a draft's history. The
      // content check above is what actually catches unusable files.
      return { success: true, manuscriptId: ms.id, version: ms.version as number | null, pendingApproval: false, conflict: false }
    }),

  /** Approve or decline a new version the author's side proposed in
   *  production. Approving makes it the manuscript in use. Production
   *  editors, the publisher manager (their publisher's works), the
   *  editor-in-chief; never for one's own paper or upload. */
  decideManuscriptVersion: protectedProcedure
    .input(z.object({ manuscriptId: z.string().uuid(), approve: z.boolean(), note: z.string().trim().max(2000).optional() }))
    .mutation(async ({ ctx, input }) => {
      const { user, prisma } = ctx
      if (!isManuscriptApprover(user.role))
        throw new TRPCError({ code: 'FORBIDDEN', message: 'A production editor or the publisher manager approves new manuscripts' })
      const ms = await prisma.manuscript.findFirst({
        where: { id: input.manuscriptId, submission: { tenantId: user.tenantId } },
        include: { uploadedBy: { select: { email: true } } },
      })
      if (!ms) throw new TRPCError({ code: 'NOT_FOUND' })
      // The scoped client: a publisher manager reaches only their works.
      const sub = await prisma.submission.findFirst({ where: { id: ms.submissionId, tenantId: user.tenantId } })
      if (!sub) throw new TRPCError({ code: 'NOT_FOUND' })
      if (ms.approvalStatus !== 'PENDING')
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'This version is not waiting for approval' })
      if (ms.uploadedById === user.id || (await isOwnPaper(prisma, user, sub)))
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Someone else on the production team has to approve your own manuscript' })

      const decided = { decidedById: user.id, decidedAt: new Date(), decisionNote: input.note || null }
      if (input.approve) {
        await prisma.$transaction(async (tx) => {
          const { _max } = await tx.manuscript.aggregate({ where: { submissionId: sub.id }, _max: { version: true } })
          await tx.manuscript.updateMany({ where: { submissionId: sub.id, isLatest: true }, data: { isLatest: false } })
          await tx.manuscript.update({
            where: { id: ms.id },
            data: { ...decided, approvalStatus: 'APPROVED', isLatest: true, version: (_max.version ?? 0) + 1 },
          })
        })
        await onNewLatest(prisma, ctx.queues, sub, user.id)
      } else {
        await prisma.manuscript.update({ where: { id: ms.id }, data: { ...decided, approvalStatus: 'DECLINED' } })
      }
      await prisma.workflowLog.create({
        data: {
          submissionId: sub.id, fromStatus: sub.status, toStatus: sub.status, performedBy: user.id,
          note: input.approve ? 'Approved the proposed manuscript version; it is now the one in use'
            : `Declined the proposed manuscript version${input.note ? `: ${input.note}` : ''}`,
        },
      })
      if (ms.uploadedBy?.email) {
        await ctx.queues[QUEUES.NOTIFICATION].add('manuscript-version-decided', {
          type: 'NOTIFICATION', to: [ms.uploadedBy.email], template: 'MANUSCRIPT_VERSION_DECIDED',
          data: { submissionId: sub.id, title: sub.title, approved: input.approve, note: input.note ?? '' },
        }).catch(err => console.error('[manuscript approval] notify failed:', err))
      }
      return { approved: input.approve }
    }),

  createBlankManuscript: protectedProcedure
    .input(z.object({ submissionId: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      const { user, prisma, minio } = ctx
      const sub = await prisma.submission.findFirst({
        where: { id: input.submissionId, tenantId: user.tenantId },
        include: { publication: { select: { title: true, publisher: { select: { name: true } } } } },
      })
      if (!sub) throw new TRPCError({ code: 'NOT_FOUND', message: 'Submission not found' })

      // Authors start a document for their own draft, or where their workflow
      // has them start the full text (a book's manuscript after the proposal,
      // a volume editor's introduction); editors/admins can create for any.
      const isEditorialRole = ['EDITOR_IN_CHIEF', 'SECTION_EDITOR', 'MANAGING_EDITOR', 'GUEST_EDITOR', 'COPY_EDITOR', 'SUPER_ADMIN', 'PRODUCTION_EDITOR', 'VENDOR_MANAGER'].includes(user.role)
      const def = workflowFor(sub.workflowKey)
      const here = stageOf(def, sub.status)
      // A book role (X5) writes where UPLOAD_RIGHTS lets it: a volume
      // editor's front matter, a chapter author's chapter.
      const mayWrite = sub.authorId === user.id || (await canCoAuthorEdit(prisma, user, sub))
        || (isBookRole(user.role) && (await mayUploadManuscript(prisma, user, sub)))
      if (!isEditorialRole && (!mayWrite || !here?.startsManuscript)) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Can only open the editor for your own DRAFT submissions' })
      }
      // Past the draft, one fresh document per stage: a second click must
      // not bury the one the author has started writing.
      if (!isEditorialRole && sub.status !== 'DRAFT') {
        const entered = await prisma.workflowLog.findFirst({
          where: { submissionId: sub.id, toStatus: sub.status }, orderBy: { createdAt: 'desc' }, select: { createdAt: true },
        })
        const since = await prisma.manuscript.findFirst({
          where: { submissionId: sub.id, ...(entered ? { uploadedAt: { gte: entered.createdAt } } : {}) }, select: { id: true },
        })
        if (entered && since)
          throw new TRPCError({ code: 'BAD_REQUEST', message: 'You already have a document for this stage. Open it in the editor instead.' })
      }

      const docxBuffer = createBlankDocxBuffer(starterParagraphs(starterDocument(def, sub.status), sub.title))
      const filename   = `manuscript-${Date.now()}.docx`
      const key        = MinioStorage.buildKey(user.tenantId, input.submissionId, filename, {
        publisher: sub.publication?.publisher?.name,
        journal:   sub.publication?.title,
      })

      await minio.putObject(
        key,
        docxBuffer,
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      )

      const ms = await prisma.$transaction(async (tx) => {
        const { _max } = await tx.manuscript.aggregate({
          where: { submissionId: input.submissionId }, _max: { version: true },
        })
        // Retire any previous "latest" version
        await tx.manuscript.updateMany({
          where: { submissionId: input.submissionId, isLatest: true },
          data:  { isLatest: false },
        })
        return tx.manuscript.create({
          data: {
            submissionId:  input.submissionId,
            format:        'DOCX',
            minioPath:     `s3://pubflow-files/${key}`,
            minioKey:      key,
            fileSizeBytes: docxBuffer.length,
            version:       (_max.version ?? 0) + 1,
            isLatest:      true,
            source: 'blank', stage: sub.status, uploadedById: user.id, savedByRole: user.role,
          },
        })
      })

      return { manuscriptId: ms.id }
    }),

  updateDraft: protectedProcedure
    .input(z.object({
      id: z.string().uuid(),
    }).merge(z.object({
      title: z.string().min(10).max(500).optional(),
      abstract: z.string().min(50).max(5000).optional(),
      keywords: z.array(z.string().min(2).max(50)).min(1).max(10).optional(),
      coAuthors: z.array(z.object({
        name: z.string(),
        email: z.string().email(),
        affiliation: z.string().optional(),
        orcid: z.string().optional(),
      })).optional(),
    })))
    .mutation(async ({ ctx, input }) => {
      const { user, prisma } = ctx
      const sub = await prisma.submission.findFirst({
        where: { id: input.id, tenantId: user.tenantId, status: 'DRAFT' },
      })
      if (!sub || (sub.authorId !== user.id && !(await canCoAuthorEdit(prisma, user, sub))))
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Submission not found or not in DRAFT status' })
      if (input.coAuthors) {
        // Who the authors are stays with the corresponding author — a
        // co-author could otherwise let anyone in by adding their email.
        if (sub.authorId !== user.id)
          throw new TRPCError({ code: 'FORBIDDEN', message: 'Only the corresponding author can change the list of co-authors' })
        // Someone taken off the list loses their access for good, rather
        // than getting it back unnoticed if they are listed again later.
        await prisma.coAuthorAccess.deleteMany({
          where: { submissionId: sub.id, email: { notIn: input.coAuthors.map(c => c.email.trim().toLowerCase()) } },
        })
      }

      return prisma.submission.update({
        where: { id: input.id },
        data: {
          title: input.title ?? sub.title,
          abstract: input.abstract ?? sub.abstract,
          keywords: input.keywords ?? sub.keywords,
          coAuthors: (input.coAuthors ?? sub.coAuthors) as any,
        },
      })
    }),

  deleteDraft: protectedProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      const { user, prisma } = ctx
      const sub = await prisma.submission.findFirst({
        where: { id: input.id, tenantId: user.tenantId, authorId: user.id, status: 'DRAFT' },
      })
      if (!sub) throw new TRPCError({ code: 'NOT_FOUND', message: 'Submission not found or not in DRAFT status' })

      await prisma.submission.delete({ where: { id: input.id } })
      return { success: true }
    }),

  getWorkflowHistory: protectedProcedure
    .input(z.object({ id: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      const { user, prisma } = ctx
      const sub = await prisma.submission.findFirst({
        where: { id: input.id, tenantId: user.tenantId },
      })
      if (!sub) throw new TRPCError({ code: 'NOT_FOUND' })
      if (noList(user.role)) throw new TRPCError({ code: 'FORBIDDEN' })
      if (['AUTHOR', 'CO_AUTHOR'].includes(user.role) && sub.authorId !== user.id
          && !(await coAuthorAccess(prisma, user, sub.id))) throw new TRPCError({ code: 'FORBIDDEN' })
      // Same boundary as byId: reviewers only see papers assigned to them,
      // and under double-blind not the history (it names the author).
      if (user.role === 'PEER_REVIEWER') {
        const assigned = await prisma.review.findFirst({ where: { submissionId: sub.id, reviewerId: user.id }, select: { id: true } })
        if (!assigned) throw new TRPCError({ code: 'FORBIDDEN' })
        if (await isBlindReviewer(prisma, user, sub)) return []
      }

      const logs = await prisma.workflowLog.findMany({
        where: { submissionId: input.id },
        include: { submission: { select: { title: true } } },
        orderBy: { createdAt: 'asc' },
      })

      // performedBy is a free-form string (a user id, or the 'SYSTEM'
      // sentinel bots use) — not a relation — so the UI showed the raw id
      // instead of a name. Resolve the distinct ids in one query.
      const userIds = Array.from(new Set(
        logs.map(l => l.performedBy).filter((id): id is string => !!id && id !== 'SYSTEM')
      ))
      const users = userIds.length > 0
        ? await prisma.user.findMany({
            where: { id: { in: userIds } },
            select: { id: true, firstName: true, lastName: true, email: true },
          })
        : []
      const nameById = new Map(users.map(u => [u.id, `${u.firstName ?? ''} ${u.lastName ?? ''}`.trim() || u.email]))

      // A paper's author doesn't see what the bots reported about it.
      const visible = seesNoReports(user, sub.authorId) ? authorLogs(logs) : logs
      return visible.map(log => ({
        ...log,
        performedByName:
          log.performedBy === 'SYSTEM' ? 'System'
          : log.performedBy ? nameById.get(log.performedBy) ?? log.performedBy
          : null,
      }))
    }),

  getManuscriptEditorUrl: protectedProcedure
    .input(z.object({ submissionId: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      const { user, prisma, minio } = ctx
      const sub = await prisma.submission.findFirst({
        where: { id: input.submissionId, tenantId: user.tenantId },
      })
      if (!sub) throw new TRPCError({ code: 'NOT_FOUND', message: 'Submission not found' })

      if (!(await canAccessManuscript(prisma, user, sub))) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Cannot access this submission' })
      }
      // The in-browser editor opens the original file.
      if (await isBlindReviewer(prisma, user, sub)) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'This journal uses double-blind review — download the anonymized copy instead.' })
      }

      // What this person may do in the file now: the permission matrix
      // (W19, packages/types/src/permissions.ts) by role, stage and file.
      // Reviewers read here: their comments are annotations in the review
      // workspace (W16), never comments inside the author's file, which
      // would carry their name to the author.
      // While someone else has the file checked out (W2), read only.
      const level = (await lockedByOther(prisma, user, sub.id)) ? 'read' as const : await manuscriptAccess(prisma, user, sub)
      const canEdit = level === 'edit'
      const editor = editorMode(level)

      // Get the latest manuscript
      const manuscript = await prisma.manuscript.findFirst({
        where: { submissionId: input.submissionId, isLatest: true },
        orderBy: { uploadedAt: 'desc' },
      })
      if (!manuscript) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'No manuscript uploaded yet' })
      }

      const fileType = FORMAT_TO_FILETYPE[manuscript.format]
      if (!fileType) {
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: `${manuscript.format} files cannot be opened in the browser editor. Use the download button to get the file.`,
        })
      }

      // Generate a presigned URL that OnlyOffice (running in Docker) can fetch.
      // Node.js runs on the Windows host and cannot resolve Docker service names like "minio",
      // so we must set region:'us-east-1' explicitly — without it, minio-js calls
      // getBucketRegionAsync() which makes a real network request to the endPoint hostname,
      // causing getaddrinfo ENOTFOUND when that hostname is a Docker-only DNS name.
      // With region set, minio-js returns it immediately without any network call.
      const ooMinioHost = process.env.ONLYOFFICE_MINIO_HOST ?? process.env.MINIO_ENDPOINT ?? 'localhost'
      const ooMinioClient = new MinioClient({
        endPoint:  ooMinioHost,
        port:      Number(process.env.MINIO_PORT ?? 9000),
        useSSL:    process.env.MINIO_USE_SSL === 'true',
        accessKey: process.env.MINIO_ACCESS_KEY ?? '',
        secretKey: process.env.MINIO_SECRET_KEY ?? '',
        region:    'us-east-1',
      })
      const docUrl = await ooMinioClient.presignedGetObject(minio.bucket, manuscript.minioKey, 3600)

      // OnlyOffice caches documents by key; use manuscript.id so a new upload gets a fresh key.
      const docKey = manuscript.id.replace(/-/g, '')

      // No fallback: a well-known default secret would let anyone forge a
      // valid editor token. If this throws, the API's own startup check
      // (plugins/onlyoffice-check.ts) already logged why it's misconfigured.
      let jwtSecret: string
      try {
        jwtSecret = requireEnv('ONLYOFFICE_JWT_SECRET')
      } catch {
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Document editor is not configured (ONLYOFFICE_JWT_SECRET missing). Contact your administrator.',
        })
      }
      // ONLYOFFICE_CALLBACK_URL should point to the API using a host reachable from inside Docker
      // (e.g. http://host.docker.internal:3001 on Windows/Mac)
      const callbackBase = process.env.ONLYOFFICE_CALLBACK_URL ?? process.env.API_URL ?? 'http://localhost:3001'
      const payload = {
        document: {
          fileType,
          key: docKey,
          title: sub.title || 'Manuscript',
          url: docUrl,
          // permissions live under document, not at the top level — the Document
          // Server ignores a top-level permissions block entirely.
          // Full editing, tracked changes only (copyediting), comments only,
          // or reading, from the permission matrix (W19).
          permissions: {
            comment:  editor.comment,
            download: true,
            edit:     editor.edit,
            print:    true,
            review:   editor.review,
          },
        },
        editorConfig: {
          callbackUrl: `${callbackBase}/wopi/callback/${input.submissionId}`,
          mode: editor.mode,
          user: {
            id:    user.id,
            name:  `${user.firstName || ''} ${user.lastName || ''}`.trim(),
            email: user.email,
          },
          customization: {
            autosave:          true,
            forcesave:         false,
            commentAuthorOnly: false,
            // Manuscript text is confidential editorial content — it must not
            // be sendable to an outside AI provider, or to an arbitrary
            // third-party plugin, without the publisher's own control.
            // Confirmed against ONLYOFFICE's own docs: `ai.disabled` (boolean,
            // default false) hides the AI Tools tab; `plugins` (boolean,
            // default true) hides the Plugins tab.
            ai:      { disabled: true },
            plugins: false,
          },
        },
      }

      // The browser config token is the JWT of the config object itself.
      // (The { payload: ... } wrapper is only for HTTP header tokens on
      // inbox/outbox requests — using it here makes the Document Server
      // reject the config with "security token is not correctly formed".)
      const token = signJwt(payload, jwtSecret)

      return {
        onlyofficeUrl: process.env.ONLYOFFICE_URL || 'http://localhost:8081',
        config:        payload,
        token,
        canEdit,
        access: level,
        format: manuscript.format,
      }
    }),

  getManuscriptDownloadUrl: protectedProcedure
    .input(z.object({
      submissionId: z.string().uuid(),
      // Optional: download a specific historical version instead of latest.
      manuscriptId: z.string().uuid().optional(),
    }))
    .query(async ({ ctx, input }) => {
      const { user, prisma, minio } = ctx
      const sub = await prisma.submission.findFirst({
        where: { id: input.submissionId, tenantId: user.tenantId },
      })
      if (!sub) throw new TRPCError({ code: 'NOT_FOUND' })
      if (!(await canAccessManuscript(prisma, user, sub))) throw new TRPCError({ code: 'FORBIDDEN' })

      const manuscript = input.manuscriptId
        ? await prisma.manuscript.findFirst({
            where: { id: input.manuscriptId, submissionId: input.submissionId },
          })
        : await prisma.manuscript.findFirst({
            where: { submissionId: input.submissionId, isLatest: true },
            orderBy: { uploadedAt: 'desc' },
          })
      if (!manuscript) throw new TRPCError({ code: 'NOT_FOUND', message: 'No manuscript uploaded yet' })

      // Double-blind: the reviewer gets the anonymized copy, never the original.
      if (await isBlindReviewer(prisma, user, sub)) {
        const key = await blindCopyKeyOrThrow(prisma, ctx.queues, manuscript)
        const ext = key.includes('.') ? key.slice(key.lastIndexOf('.')) : ''
        const filename = `manuscript-v${manuscript.version}-anonymized${ext}`
        const url = await minio.client.presignedGetObject(minio.bucket, key, 3600,
          { 'response-content-disposition': `attachment; filename="${filename}"` })
        return { url, format: manuscript.format, filename }
      }

      // Browser-accessible URL — use the public MinIO endpoint (localhost:9000).
      // Always a download (W20): the uploader chose the stored content type,
      // so opened in the browser a manuscript could be served as a web page.
      const filename = manuscript.minioKey.split('/').pop() ?? 'manuscript'
      const url = await minio.client.presignedGetObject(minio.bucket, manuscript.minioKey, 3600, {
        'response-content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
        'response-content-type': 'application/octet-stream',
      })
      return { url, format: manuscript.format, filename }
    }),

  getManuscriptVersions: protectedProcedure
    .input(z.object({ submissionId: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      const { user, prisma } = ctx
      const sub = await prisma.submission.findFirst({
        where: { id: input.submissionId, tenantId: user.tenantId },
      })
      if (!sub) throw new TRPCError({ code: 'NOT_FOUND' })

      if (!(await canAccessManuscript(prisma, user, sub))) {
        throw new TRPCError({ code: 'FORBIDDEN' })
      }

      const versions = await prisma.manuscript.findMany({
        where: { submissionId: input.submissionId },
        // Proposed versions (version 0) first: they are what needs doing.
        orderBy: [{ approvalStatus: { sort: 'asc', nulls: 'last' } }, { version: 'desc' }],
        include: { uploadedBy: { select: { firstName: true, lastName: true, email: true } } },
      })
      return (await isBlindReviewer(prisma, user, sub)) ? versions.map(safeManuscript) : versions
    }),

  // ── Double-blind review: the reviewers' anonymized copy (editors) ──
  // The Anonymizer bot makes it automatically; editors check its report,
  // download the copy, re-run it, or upload their own replacement.

  getBlindCopyUrl: editorialProcedure
    .input(z.object({ manuscriptId: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      const ms = await blindCopyManuscript(ctx.prisma, ctx.user.tenantId, input.manuscriptId)
      if (!ms.anonymizedKey) throw new TRPCError({ code: 'NOT_FOUND', message: 'There is no anonymized copy of this version yet.' })
      const ext = ms.anonymizedKey.includes('.') ? ms.anonymizedKey.slice(ms.anonymizedKey.lastIndexOf('.')) : ''
      const url = await ctx.minio.client.presignedGetObject(ctx.minio.bucket, ms.anonymizedKey, 900,
        { 'response-content-disposition': `attachment; filename="manuscript-v${ms.version}-anonymized${ext}"` })
      return { url }
    }),

  regenerateBlindCopy: editorialProcedure
    .input(z.object({ manuscriptId: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      const ms = await blindCopyManuscript(ctx.prisma, ctx.user.tenantId, input.manuscriptId)
      await requestBlindCopy(ctx.prisma, ctx.queues, ms, { force: true })
      return { success: true }
    }),

  getBlindCopyUploadUrl: editorialProcedure
    .input(z.object({
      manuscriptId: z.string().uuid(), filename: z.string(), mimeType: z.string(), size: z.number(),
    }))
    .mutation(async ({ ctx, input }) => {
      const ms = await blindCopyManuscript(ctx.prisma, ctx.user.tenantId, input.manuscriptId)
      const type = MANUSCRIPT_TYPES[input.mimeType]
      if (!type) throw new TRPCError({ code: 'BAD_REQUEST', message: `"${input.filename}" isn't an accepted manuscript format. ${ACCEPTED_MANUSCRIPT_FORMATS}` })
      if (input.size === 0) throw new TRPCError({ code: 'BAD_REQUEST', message: 'The file is empty.' })
      const ext = input.filename.includes('.') ? input.filename.slice(input.filename.lastIndexOf('.')).toLowerCase() : ''
      const key = `${ms.minioKey.replace(/\.[^./]+$/, '')}.blind-editor-${Date.now()}${ext}`
      const uploadUrl = await ctx.minio.getPresignedUrl(key)
      const uploadId = randomUUID()
      await ctx.redis.set(`blind-copy-upload:${uploadId}`, JSON.stringify({
        manuscriptId: ms.id, tenantId: ctx.user.tenantId, userId: ctx.user.id, key, kind: type.kind,
      }), 'EX', 60 * 60)
      return { uploadId, uploadUrl }
    }),

  confirmBlindCopy: editorialProcedure
    .input(z.object({ manuscriptId: z.string().uuid(), uploadId: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      const { prisma, minio, redis, user } = ctx
      const ms = await blindCopyManuscript(prisma, user.tenantId, input.manuscriptId)
      const raw = await redis.get(`blind-copy-upload:${input.uploadId}`)
      const pending = raw ? JSON.parse(raw) as { manuscriptId: string; tenantId: string; userId: string; key: string; kind: ManuscriptKind } : null
      if (!pending || pending.manuscriptId !== ms.id || pending.tenantId !== user.tenantId || pending.userId !== user.id)
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'This upload has expired. Please upload the file again.' })
      let size: number
      try {
        size = (await minio.client.statObject(minio.bucket, pending.key)).size
      } catch {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'File upload verification failed' })
      }
      const verdict = await checkManuscript(minioReader(minio.client, minio.bucket, pending.key, size), pending.kind)
      await redis.del(`blind-copy-upload:${input.uploadId}`)
      if (!verdict.ok) {
        await minio.client.removeObject(minio.bucket, pending.key).catch(() => {})
        throw new TRPCError({ code: 'BAD_REQUEST', message: verdict.message })
      }
      await prisma.manuscript.update({
        where: { id: ms.id },
        data: {
          anonymizedKey: pending.key,
          anonymization: { status: 'done', source: 'editor', uploadedBy: user.id, ranAt: new Date().toISOString() },
          submission: { update: { workflowLogs: { create: {
            toStatus: ms.submission.status, performedBy: user.id,
            note: `Blind-review copy of v${ms.version} replaced by an editor`,
          } } } },
        },
      })
      return { success: true }
    }),

  stats: protectedProcedure.query(async ({ ctx }) => {
    const { user, prisma } = ctx
    const where = { tenantId: user.tenantId }

    const groups = await prisma.submission.groupBy({
      by: ['status'],
      where,
      _count: { id: true },
    })

    const statusCounts: Record<string, number> = {}
    let total = 0
    for (const g of groups) {
      statusCounts[g.status] = g._count.id
      total += g._count.id
    }

    return { total, statusCounts }
  }),

  advanceStatus: workflowProcedure
    .input(z.object({
      submissionId: z.string().uuid(),
      toStatus: SubmissionStatusSchema,
      note: z.string().optional(),
      // The editor has seen the outstanding-artwork warning and chose to
      // continue to typesetting anyway.
      acknowledgeArtworkIssues: z.boolean().optional(),
    }))
    .mutation(async ({ ctx, input }) => {
      const { user, prisma, queues } = ctx
      const sub = await prisma.submission.findFirst({
        where: { id: input.submissionId, tenantId: user.tenantId },
      })
      if (!sub) throw new TRPCError({ code: 'NOT_FOUND' })
      // Every check below asks the article's own workflow (X4).
      const def = workflowFor(sub.workflowKey)
      const phase = stageOf(def, sub.status)?.phase
      // Production editors and vendor managers move articles through
      // production only — never through desk/peer review.
      if (['PRODUCTION_EDITOR', 'VENDOR_MANAGER'].includes(user.role) && phase !== 'production')
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Production staff can only move articles that are in production' })
      // The editorial office (managing / guest editors) runs screening and
      // peer review only, never production.
      if (['MANAGING_EDITOR', 'GUEST_EDITOR'].includes(user.role) && phase !== 'editorial')
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Production is handled by the production team' })
      // Book and publisher roles (X5) move works only through the phases
      // their rule names: a volume editor through review, a project editor
      // through production.
      if (isBookRole(user.role) && !(phase && (ROLE_RULES[user.role].moves as readonly string[]).includes(phase)))
        throw new TRPCError({ code: 'FORBIDDEN', message: `A ${ROLE_RULES[user.role].label.toLowerCase()} cannot move this work on at this stage` })
      // Accept / reject / revise are editorial decisions: chief editors record
      // them with makeDecision. This used to let anyone who could advance a
      // submission jump PEER_REVIEW → ACCEPTED/REJECTED without one.
      if (decisionOnlyStatuses(def).includes(input.toStatus))
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Record an editorial decision instead (editor-in-chief).' })
      if (!findMove(def, sub.status, input.toStatus))
        throw new TRPCError({ code: 'BAD_REQUEST', message: `Cannot transition from ${sub.status} to ${input.toStatus}` })

      // Moves with dedicated paths, with their own checks and side effects:
      // publishing goes through an issue (DOIs, deposits, XML validation
      // gate), withdrawing cancels open reviews and tells everyone involved,
      // assigning a copy editor creates the task alongside the move.
      const move = findMove(def, sub.status, input.toStatus, 'advance')
      if (!move) {
        const action = findMove(def, sub.status, input.toStatus)!.action
        throw new TRPCError({ code: 'BAD_REQUEST', message: OTHER_PATH[action] ?? `Cannot transition from ${sub.status} to ${input.toStatus}` })
      }
      if (move.minRole && !hasMinRole(user.role, move.minRole))
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Only the editor-in-chief can make this move' })
      const gates = move.gates ?? []

      // Proofreading can't be skipped: APPROVED means a proofreader signed
      // off. A generic "Approved" button on the editorial queue used to move
      // a paper here with no proof review at all.
      if (gates.includes('proof-approved') && !(await isProofApproved(prisma, input.submissionId))) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'A proofreader must approve the proof first. Open the Proof review page to assign one or check progress.',
        })
      }
      // Accepted corrections must be in the text before it is approved (a
      // paper used to reach Approved with them never applied).
      if (gates.includes('proof-approved')) {
        const pending = await unappliedCorrections(prisma, input.submissionId)
        if (pending) throw new TRPCError({ code: 'BAD_REQUEST', message: `${pending} accepted correction${pending === 1 ? ' is' : 's are'} not applied yet. Apply them from the proof workbench and typeset again, or reject them.` })
      }

      // Files the QA flagged, or nobody has reviewed yet, are a warning
      // rather than a hard block — a 72 dpi figure may be acceptable — but
      // the editor must see them before typesetting starts, not discover
      // them in the proof. Every asset counts, supplementary files included:
      // QA can't read those, so they wait for an editor's approval on the
      // Artwork Review page.
      if (gates.includes('artwork-reviewed') && !input.acknowledgeArtworkIssues) {
        const outstanding = await prisma.asset.findMany({
          where: {
            submissionId: input.submissionId,
            status: { not: 'APPROVED' },
          },
          select: { filename: true, status: true },
        })
        if (outstanding.length) {
          const list = outstanding.slice(0, 5).map(a => `${a.filename} (${STATUS_WORDS[a.status] ?? a.status})`).join(', ')
          throw new TRPCError({
            code: 'PRECONDITION_FAILED',
            message: `${outstanding.length} file${outstanding.length === 1 ? '' : 's'} not approved: ${list}${outstanding.length > 5 ? ', …' : ''}.`,
          })
        }
      }

      // Copy editing has its own dedicated endpoints (copyEdit.assign/approve)
      // that create/complete the actual task alongside the status move — this
      // generic transition must never be used to skip past either step, or a
      // paper reaches ARTWORK_PROCESSING with no copy edit ever having
      // happened at all.
      if (gates.includes('copyedit-approved')) {
        const approved = await prisma.copyEdit.findFirst({
          where: { submissionId: input.submissionId, status: 'APPROVED' },
        })
        if (!approved) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'The copy edit must be approved first (copyEdit.approve) — this transitions the submission for you.',
          })
        }
      }

      // Returning a paper to its author before review needs the reason; the
      // author is emailed it, and no revision round is used.
      const returnedToAuthor = input.toStatus === 'DRAFT' && DESK_REJECT_STAGES.includes(sub.status)
      if (returnedToAuthor && !input.note?.trim())
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Say what the author needs to change before the paper can go to review.' })

      // Preflight gate: a PDF_PRINT output must have passed (or warned — not
      // failed) preflight before the submission can move into PROOF_REVIEW.
      if (gates.includes('print-preflight')) await assertReadyForProof(prisma, input.submissionId)

      // An edited volume or reference work is assembled, and a set indexed,
      // only once every part is ready.
      if (gates.includes('children-ready')) {
        const problem = await partsNotReady(prisma, sub.id, def)
        if (problem) throw new TRPCError({ code: 'PRECONDITION_FAILED', message: problem })
      }

      // A book is published directly (books have no issues). Its ready
      // parts (chapters, entries, volumes waiting for the set) go with it.
      if (input.toStatus === 'PUBLISHED') {
        const now = new Date()
        const parts = await partsToPublish(prisma, sub.id, def)
        const chapterIds = parts.map(p => p.id)
        const updated = await prisma.$transaction(async (tx) => {
          for (const part of parts) {
            await tx.submission.update({
              where: { id: part.id },
              data: {
                status: 'PUBLISHED', publishedAt: now,
                workflowLogs: { create: { fromStatus: part.from, toStatus: 'PUBLISHED', performedBy: user.id, note: 'Published with the book it is part of' } },
              },
            })
          }
          return tx.submission.update({
            where: { id: sub.id },
            data: {
              status: 'PUBLISHED', publishedAt: now,
              workflowLogs: { create: { fromStatus: sub.status, toStatus: 'PUBLISHED', performedBy: user.id, note: input.note } },
            },
          })
        })
        await dispatchStageBots(prisma, queues, sub.id, 'PUBLISHED')
        for (const id of chapterIds) await dispatchStageBots(prisma, queues, id, 'PUBLISHED')
        return updated
      }

      const updated = await prisma.submission.update({
        where: { id: input.submissionId },
        data: {
          status: input.toStatus,
          workflowLogs: {
            create: {
              fromStatus: sub.status,
              toStatus: input.toStatus,
              performedBy: user.id,
              note: input.note,
            },
          },
        },
      })

      if (returnedToAuthor) {
        await queues[QUEUES.NOTIFICATION].add('returned-to-author', {
          type: 'NOTIFICATION', to: [], template: 'RETURNED_TO_AUTHOR',
          data: { submissionId: sub.id, title: sub.title, reason: input.note!.trim() },
        })
      }

      // Stage bots owning the new status run automatically.
      await dispatchStageBots(prisma, queues, input.submissionId, input.toStatus)

      return updated
    }),

  // ── Compliance (ethics, data availability, licensing) ──

  // Author-editable compliance fields. Callable while still a DRAFT and
  // right up through SUBMITTED (editors may ask the author to amend a
  // statement without reopening the whole submission).
  updateCompliance: protectedProcedure
    .input(z.object({
      id: z.string().uuid(),
      ethicsStatement: z.string().max(5000).optional(),
      trialRegistrationNumber: z.string().max(200).optional(),
      fundingStatement: z.string().max(5000).optional(),
      coiStatement: z.string().max(5000).optional(),
      dataAvailabilityStatement: z.string().max(5000).optional(),
      licenseType: z.enum(LICENSE_TYPES).optional(),
      agreeToCopyright: z.boolean().optional(),
    }))
    .mutation(async ({ ctx, input }) => {
      const { user, prisma } = ctx
      const sub = await prisma.submission.findFirst({ where: { id: input.id, tenantId: user.tenantId } })
      // Someone else's paper stays "not found", unless they're its co-author:
      // then they're told why.
      if (!sub || (sub.authorId !== user.id && !(await coAuthorAccess(prisma, user, sub.id))))
        throw new TRPCError({ code: 'NOT_FOUND' })
      if (sub.authorId !== user.id)
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Only the corresponding author can change the licence, copyright agreement and statements.' })
      if (!['DRAFT', 'SUBMITTED', 'REVISION_REQUIRED', 'REVISED'].includes(sub.status))
        throw new TRPCError({ code: 'BAD_REQUEST', message: `Cannot edit compliance info while ${sub.status}` })
      if (input.licenseType) await assertLicenceOffered(prisma, user.tenantId, sub.publicationId, input.licenseType)

      const { id, agreeToCopyright, ...fields } = input
      return prisma.submission.update({
        where: { id },
        data: {
          ...fields,
          // Keep the date it was first agreed when it's saved again.
          ...(agreeToCopyright !== undefined
            ? { copyrightAgreedAt: agreeToCopyright ? (sub.copyrightAgreedAt ?? new Date()) : null }
            : {}),
        },
      })
    }),

  // Re-run the ethics/data-availability/license bots on demand — useful
  // after the author edits a statement without waiting for the next status
  // transition (which already triggers all three automatically on SUBMITTED).
  runComplianceCheck: protectedProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      const { user, prisma, queues } = ctx
      const sub = await prisma.submission.findFirst({
        where: { id: input.id, tenantId: user.tenantId },
      })
      if (!sub) throw new TRPCError({ code: 'NOT_FOUND' })
      const isEditor = isEditorialStaff(user.role)
      if (sub.authorId !== user.id && !isEditor)
        throw new TRPCError({ code: 'FORBIDDEN' })

      await queues[QUEUES.COMPLIANCE].add('ethics', { type: 'ETHICS', submissionId: input.id })
      await queues[QUEUES.COMPLIANCE].add('data-availability', { type: 'DATA_AVAILABILITY', submissionId: input.id })
      await queues[QUEUES.COMPLIANCE].add('license', { type: 'LICENSE', submissionId: input.id })

      return { queued: true }
    }),
})
