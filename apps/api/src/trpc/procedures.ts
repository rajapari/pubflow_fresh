import { initTRPC, TRPCError } from '@trpc/server'
import { ZodError } from 'zod'
import { Prisma } from '@pubflow/db'
import type { Context } from './context.js'
import { hideBotReports } from '../lib/author-view.js'
import { auditMutation } from '../lib/audit.js'
import type { UserRole } from '@pubflow/types'
import {
  UPLOAD_RIGHTS, hasMinRole, isProductionManager, isSetupManager, isEditorialStaff, isIntegrityStaff,
  isFinanceStaff, isMarketingStaff, isStatsViewer,
} from '@pubflow/types'

const t = initTRPC.context<Context>().create({
  isDev: false,
  errorFormatter({ shape, error }) {
    // Never send a stack trace (it has local file paths) to the browser, in
    // any environment: this must not depend on NODE_ENV being set right.
    // Error messages still go out (callers show them); the full error is
    // logged on the server (plugins/trpc.ts).
    const { stack: _stack, ...dataWithoutStack } = shape.data
    // An unexpected failure's own message is internal too (Prisma's quotes
    // the source file and the query). Messages we wrote have no cause.
    const unexpected = error.code === 'INTERNAL_SERVER_ERROR' && !!error.cause
    return {
      ...shape,
      ...(unexpected ? { message: 'Something went wrong on our side. Please try again.' } : {}),
      data: {
        ...dataWithoutStack,
        zodError: error.cause instanceof ZodError ? error.cause.flatten() : null,
      },
    }
  },
})

export const router    = t.router
export const middleware = t.middleware

type TRPCProcedure = typeof t.procedure

// findUniqueOrThrow/findFirstOrThrow raise Prisma's own NotFoundError
// (P2025), not a TRPCError — left unhandled, tRPC wraps it as a 500 and
// forwards the raw ORM message to the client ("An operation failed because
// it depends on one or more records that were required but not found.")
// instead of the clean 404 used everywhere else in the API. Applied first,
// ahead of every other middleware, so it covers every procedure uniformly.
const catchNotFound = middleware(async ({ next }) => {
  const result = await next()
  if (!result.ok && result.error.cause instanceof Prisma.PrismaClientKnownRequestError
      && result.error.cause.code === 'P2025') {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Not found' })
  }
  return result
})

const isAuth = catchNotFound.unstable_pipe(async ({ ctx, next, type, path, getRawInput }) => {
  if (!ctx.user) throw new TRPCError({ code: 'UNAUTHORIZED' })
  const user = ctx.user as NonNullable<typeof ctx.user>
  const result = await next({ ctx: { ...ctx, user } })
  // Audit trail (X7): every change a person makes, allowed or refused.
  if (type === 'mutation') {
    await auditMutation({
      user, path, input: await getRawInput().catch(() => undefined), ok: result.ok,
      data: result.ok ? result.data : undefined,
      error: result.ok ? undefined : { code: result.error.code, message: result.error.message },
    })
  }
  // Bot reports never reach a paper's author or reviewers (lib/author-view.ts).
  return result.ok ? { ...result, data: hideBotReports(result.data, user) } : result
})

const hasRole = (min: UserRole) =>
  isAuth.unstable_pipe(({ ctx, next }) => {
    if (!hasMinRole(ctx.user.role, min))
      throw new TRPCError({ code: 'FORBIDDEN', message: `Requires ${min} role` })
    return next({ ctx })
  })

const inGroup = (allowed: (role: string) => boolean, label: string) =>
  isAuth.unstable_pipe(({ ctx, next }) => {
    if (!allowed(ctx.user.role))
      throw new TRPCError({ code: 'FORBIDDEN', message: `Requires a role with ${label} access` })
    return next({ ctx })
  })

export const publicProcedure      = t.procedure.use(catchNotFound)
export const protectedProcedure   = t.procedure.use(isAuth)
export const editorProcedure      = t.procedure.use(hasRole('SECTION_EDITOR'))
export const chiefEditorProcedure = t.procedure.use(hasRole('EDITOR_IN_CHIEF'))
export const adminProcedure       = t.procedure.use(hasRole('SUPER_ADMIN'))
// Production stages (assign copy editors, artwork, typesetting, proofs,
// issues, moving articles through production): section editors and above
// plus PRODUCTION_EDITOR, who has no editorial (peer review) powers.
export const productionProcedure  = t.procedure.use(inGroup(isProductionManager, 'production'))
// Publisher/journal production setup (templates, covers, settings, files).
export const setupProcedure       = t.procedure.use(inGroup(isSetupManager, 'production setup'))
// Publisher-side production only (issues, publishing order): not a vendor.
// A book's project editor (X5) works on their book, not on journal issues.
export const inHouseProductionProcedure = productionProcedure.use(({ ctx, next }) => {
  if (ctx.user.vendorId || ctx.user.role === 'PROJECT_EDITOR')
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Issues are managed by the publisher' })
  return next({ ctx })
})
// Peer-review workflow: screening, reviewer assignment and chasing, reading
// reviews. Guest editors pass but their database client only contains their
// special issues' papers (lib/access-scope.ts).
export const editorialProcedure   = t.procedure.use(inGroup(isEditorialStaff, 'editorial'))
export const integrityProcedure   = t.procedure.use(inGroup(isIntegrityStaff, 'research integrity'))
export const financeProcedure     = t.procedure.use(inGroup(isFinanceStaff, 'finance'))
export const marketingProcedure   = t.procedure.use(inGroup(isMarketingStaff, 'marketing'))
export const statsProcedure       = t.procedure.use(inGroup(isStatsViewer, 'statistics'))
// Bulk import (Settings › Import structure): the roles UPLOAD_RIGHTS lets
// (X5). A publisher manager imports into their own publishers only.
export const importProcedure      = t.procedure.use(inGroup(r => UPLOAD_RIGHTS[r as UserRole]?.bulkImport === true, 'bulk import'))
// Moving a submission along (advanceStatus): production staff within
// production, the editorial office within screening/peer review.
export const workflowProcedure    = t.procedure.use(inGroup(r => isProductionManager(r) || isEditorialStaff(r), 'workflow'))
