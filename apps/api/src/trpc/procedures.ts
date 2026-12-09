import { initTRPC, TRPCError } from '@trpc/server'
import { ZodError } from 'zod'
import { Prisma } from '@pubflow/db'
import type { Context } from './context.js'
import type { UserRole } from '@pubflow/types'
import {
  hasMinRole, isProductionManager, isSetupManager, isEditorialStaff, isIntegrityStaff,
  isFinanceStaff, isMarketingStaff, isStatsViewer,
} from '@pubflow/types'

const t = initTRPC.context<Context>().create({
  errorFormatter({ shape, error }) {
    // tRPC's own default already omits shape.data.stack outside dev (gated
    // on NODE_ENV internally), but that's an implicit library default this
    // code never states — stripping it explicitly here means production
    // safety doesn't depend on tRPC's internals staying the same, and
    // reviewing this file is enough to confirm it rather than needing to
    // check @trpc/server's source too. Error *messages* still reach the
    // client either way (callers rely on them for validation feedback);
    // only the Node stack trace (with local filesystem paths) is removed.
    const { stack: _stack, ...dataWithoutStack } = shape.data
    return {
      ...shape,
      data: {
        ...(process.env.NODE_ENV === 'production' ? dataWithoutStack : shape.data),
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

const isAuth = catchNotFound.unstable_pipe(({ ctx, next }) => {
  if (!ctx.user) throw new TRPCError({ code: 'UNAUTHORIZED' })
  return next({ ctx: { ...ctx, user: ctx.user as NonNullable<typeof ctx.user> } })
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
export const inHouseProductionProcedure = productionProcedure.use(({ ctx, next }) => {
  if (ctx.user.vendorId) throw new TRPCError({ code: 'FORBIDDEN', message: 'Issues are managed by the publisher' })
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
// Moving a submission along (advanceStatus): production staff within
// production, the editorial office within screening/peer review.
export const workflowProcedure    = t.procedure.use(inGroup(r => isProductionManager(r) || isEditorialStaff(r), 'workflow'))
