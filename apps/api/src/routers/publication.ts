import { z } from 'zod'
import { TRPCError } from '@trpc/server'
import { router, publicProcedure, protectedProcedure, chiefEditorProcedure, adminProcedure, setupProcedure } from '../trpc/procedures.js'
import { assertScope } from '../lib/production-scope.js'
import { QUEUES, VENDOR_STAFF_ROLES } from '@pubflow/types'
import { createKeycloakUser } from '../lib/keycloak-admin.js'

export const publicationRouter = router({
  list: protectedProcedure.query(async ({ ctx }) => {
    return ctx.prisma.publication.findMany({
      where:   { tenantId: ctx.user.tenantId, status: 'ACTIVE' },
      include: {
        publisher: { select: { id: true, name: true } },
        _count:    { select: { submissions: true } },
      },
      orderBy: { title: 'asc' },
    })
  }),

  // Publisher → journals tree for the submission wizard's cascading selects.
  // One round trip; the client filters journals by the chosen publisher.
  listGrouped: protectedProcedure.query(async ({ ctx }) => {
    return ctx.prisma.publisher.findMany({
      where: { tenantId: ctx.user.tenantId },
      select: {
        id:   true,
        name: true,
        publications: {
          where:   { status: 'ACTIVE' },
          select:  { id: true, title: true, type: true, issn: true, isbn: true, description: true, submissionGuidelines: true },
          orderBy: { title: 'asc' },
        },
      },
      orderBy: { name: 'asc' },
    })
  }),

  byId: protectedProcedure
    .input(z.object({ id: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      const pub = await ctx.prisma.publication.findFirst({
        where: { id: input.id, tenantId: ctx.user.tenantId },
        include: {
          _count:    { select: { submissions: true } },
          publisher: { select: { id: true, name: true } },
        },
      })
      if (!pub) throw new TRPCError({ code: 'NOT_FOUND' })
      return pub
    }),

  create: chiefEditorProcedure
    .input(z.object({
      title:          z.string().min(1).max(500),
      type:           z.enum(['JOURNAL', 'BOOK', 'BOOK_SERIES', 'PROCEEDINGS']),
      issn:           z.string().optional(),
      isbn:           z.string().optional(),
      description:    z.string().optional(),
      publisherId:    z.string().uuid().optional(),
      // Article Processing Charge, in whole currency units (dollars, not
      // cents) for a friendlier API surface — converted to cents for storage.
      apcAmount:      z.number().min(0).optional(),
      apcCurrency:    z.string().length(3).toLowerCase().optional(),
    }))
    .mutation(async ({ ctx, input }) => {
      const { apcAmount, apcCurrency, ...rest } = input
      if (input.publisherId) await assertScope(ctx.prisma, ctx.user.tenantId, { publisherId: input.publisherId })
      return ctx.prisma.publication.create({
        data: {
          tenantId: ctx.user.tenantId,
          ...rest,
          ...(apcAmount !== undefined ? { apcAmountCents: Math.round(apcAmount * 100) } : {}),
          ...(apcCurrency ? { apcCurrency } : {}),
        },
      })
    }),

  update: chiefEditorProcedure
    .input(z.object({
      id:                   z.string().uuid(),
      title:                z.string().min(1).max(500).optional(),
      description:          z.string().max(5000).optional(),
      issn:                 z.string().optional(),
      isbn:                 z.string().optional(),
      submissionGuidelines: z.string().max(20000).optional(),
      reviewerInstructions: z.string().max(20000).optional(),
      // Article Processing Charge, in whole currency units — null explicitly
      // clears the APC (no charge for this publication); undefined leaves it
      // unchanged.
      apcAmount:            z.number().min(0).nullable().optional(),
      apcCurrency:          z.string().length(3).toLowerCase().optional(),
      doubleBlindReview:    z.boolean().optional(),
    }))
    .mutation(async ({ ctx, input }) => {
      const { id, apcAmount, apcCurrency, ...data } = input
      const pub = await ctx.prisma.publication.findFirst({
        where: { id, tenantId: ctx.user.tenantId },
      })
      if (!pub) throw new TRPCError({ code: 'NOT_FOUND' })
      return ctx.prisma.publication.update({
        where: { id },
        data: {
          ...data,
          ...(apcAmount !== undefined
            ? { apcAmountCents: apcAmount === null ? null : Math.round(apcAmount * 100) }
            : {}),
          ...(apcCurrency ? { apcCurrency } : {}),
        },
      })
    }),

  // Author guidelines are production setup too — production editors may
  // edit them, without the editorial settings (APC, double-blind review,
  // reviewer instructions) that publication.update also covers.
  updateGuidelines: setupProcedure
    .input(z.object({
      id:                   z.string().uuid(),
      submissionGuidelines: z.string().max(20000),
    }))
    .mutation(async ({ ctx, input }) => {
      await assertScope(ctx.prisma, ctx.user.tenantId, { publicationId: input.id })
      return ctx.prisma.publication.update({
        where: { id: input.id },
        data:  { submissionGuidelines: input.submissionGuidelines },
        select: { id: true, submissionGuidelines: true },
      })
    }),

  archive: chiefEditorProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      const pub = await ctx.prisma.publication.findFirst({
        where: { id: input.id, tenantId: ctx.user.tenantId },
      })
      if (!pub) throw new TRPCError({ code: 'NOT_FOUND' })
      return ctx.prisma.publication.update({
        where: { id: input.id },
        data:  { status: 'ARCHIVED' },
      })
    }),
})

const ALL_ROLES = ['SUPER_ADMIN','EDITOR_IN_CHIEF','SECTION_EDITOR','MANAGING_EDITOR','GUEST_EDITOR',
  'PRODUCTION_EDITOR','VENDOR_MANAGER','COPY_EDITOR','ARTWORK_EDITOR','TYPESETTER','PROOF_READER',
  'RESEARCH_INTEGRITY_OFFICER','FINANCE_MANAGER','MARKETING_MANAGER','BOARD_MEMBER',
  'PEER_REVIEWER','AUTHOR','CO_AUTHOR','READER'] as const
const INVITABLE_ROLES = ['SECTION_EDITOR','MANAGING_EDITOR','GUEST_EDITOR','PRODUCTION_EDITOR','VENDOR_MANAGER',
  'COPY_EDITOR','ARTWORK_EDITOR','TYPESETTER','PROOF_READER','RESEARCH_INTEGRITY_OFFICER','FINANCE_MANAGER',
  'MARKETING_MANAGER','BOARD_MEMBER','PEER_REVIEWER','AUTHOR','CO_AUTHOR'] as const

// A vendor is only meaningful for production staff; a vendor manager must
// belong to one (that is what makes them a vendor's project manager).
async function checkVendor(prisma: any, tenantId: string, role: string, vendorId: string | null | undefined) {
  if (!vendorId) {
    if (role === 'VENDOR_MANAGER') {
      throw new TRPCError({ code:'BAD_REQUEST', message:'A vendor manager must belong to a vendor' })
    }
    return
  }
  if (!(VENDOR_STAFF_ROLES as readonly string[]).includes(role)) {
    throw new TRPCError({ code:'BAD_REQUEST', message:'Only production roles can belong to a vendor' })
  }
  const vendor = await prisma.vendor.findFirst({ where: { id: vendorId, tenantId }, select: { id: true } })
  if (!vendor) throw new TRPCError({ code:'NOT_FOUND', message:'Vendor not found' })
}

export const tenantRouter = router({
  current: protectedProcedure.query(async ({ ctx }) => {
    return ctx.prisma.tenant.findUnique({
      where:   { id: ctx.user.tenantId },
      include: { settings: true },
    })
  }),

  updateSettings: chiefEditorProcedure
    .input(z.object({
      primaryColor:          z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
      defaultCitationStyle:  z.string().optional(),
      enablePeerReview:      z.boolean().optional(),
      enableDoiRegistration: z.boolean().optional(),
      doiPrefix:             z.string().optional(),
      crossrefLoginId:       z.string().optional(),
      crossrefLoginPassword: z.string().optional(),
      pmcFtpHost:            z.string().optional(),
      pmcFtpUsername:        z.string().optional(),
      pmcFtpPassword:        z.string().optional(),
      pmcFtpPath:            z.string().optional(),
      enablePrintOnDemand:   z.boolean().optional(),
      luluClientKey:         z.string().optional(),
      luluClientSecret:      z.string().optional(),
      luluPodPackageId:      z.string().optional(),
    }))
    .mutation(async ({ ctx, input }) => {
      return ctx.prisma.tenantSettings.upsert({
        where:  { tenantId: ctx.user.tenantId },
        update: input,
        create: { tenantId: ctx.user.tenantId, ...input },
      })
    }),

  // ── Self-service registration (public — no auth) ──────────────────────
  register: publicProcedure
    .input(z.object({
      orgName:   z.string().min(2).max(200),
      slug:      z.string().min(2).max(50).regex(/^[a-z0-9-]+$/, 'Slug must be lowercase letters, numbers and hyphens only'),
      firstName: z.string().min(1).max(100),
      lastName:  z.string().min(1).max(100),
      email:     z.string().email(),
      plan:      z.enum(['STARTER', 'PROFESSIONAL', 'ENTERPRISE']).default('STARTER'),
    }))
    .mutation(async ({ ctx, input }) => {
      const slugTaken = await ctx.prisma.tenant.findUnique({ where: { slug: input.slug } })
      if (slugTaken) throw new TRPCError({ code: 'CONFLICT', message: 'This organisation slug is already taken' })

      let keycloakId: string
      try {
        keycloakId = await createKeycloakUser(input.email)
      } catch (err: any) {
        throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: `Account setup failed: ${err.message}` })
      }

      const result = await ctx.prisma.$transaction(async tx => {
        const tenant = await tx.tenant.create({
          data: {
            name:   input.orgName,
            slug:   input.slug,
            plan:   input.plan,
            status: 'ACTIVE',
            settings: { create: { primaryColor: '#534AB7', enablePeerReview: true } },
          },
        })
        const user = await tx.user.create({
          data: {
            tenantId:  tenant.id,
            keycloakId,
            email:     input.email,
            firstName: input.firstName,
            lastName:  input.lastName,
            role:      'EDITOR_IN_CHIEF',
            status:    'ACTIVE',
          },
        })
        // Give the new org its own publisher — not a shared catalog of
        // unrelated (previously real-world trademarked) publishers — so the
        // submission wizard's publisher dropdown has exactly one option:
        // their own.
        await tx.publisher.create({ data: { tenantId: tenant.id, name: input.orgName } })
        return { tenant, user }
      })

      return {
        tenantId: result.tenant.id,
        userId:   result.user.id,
        message:  'Organisation created. Check your email to set your password.',
      }
    }),

  // ── User management ─────────────────────────────────────────────────────

  listUsers: chiefEditorProcedure
    .input(z.object({ status: z.enum(['ACTIVE','INVITED','SUSPENDED']).optional() }))
    .query(async ({ ctx, input }) => {
      return ctx.prisma.user.findMany({
        where: {
          tenantId: ctx.user.tenantId,
          status:   input.status ?? { not: 'SUSPENDED' },
        },
        select: { id:true, email:true, firstName:true, lastName:true, affiliation:true, role:true, status:true, createdAt:true,
                  vendorId:true, vendor: { select: { name:true } } },
        orderBy: [{ status:'asc' }, { firstName:'asc' }],
      })
    }),

  inviteUser: chiefEditorProcedure
    .input(z.object({
      email:     z.string().email(),
      role:      z.enum(INVITABLE_ROLES),
      firstName: z.string().max(100).optional(),
      lastName:  z.string().max(100).optional(),
      // Needed for reviewers: the reviewer matcher's conflict-of-interest
      // check compares it with the authors' affiliations.
      affiliation: z.string().trim().max(200).optional(),
      vendorId:  z.string().uuid().optional(),
    }))
    .mutation(async ({ ctx, input }) => {
      const { queues } = ctx
      await checkVendor(ctx.prisma, ctx.user.tenantId, input.role, input.vendorId)

      // Prevent duplicates within same tenant
      const existing = await ctx.prisma.user.findFirst({
        where: { tenantId: ctx.user.tenantId, email: input.email },
      })
      if (existing) throw new TRPCError({ code:'CONFLICT', message:'User already exists in this organisation' })

      let keycloakId: string
      try {
        keycloakId = await createKeycloakUser(input.email)
      } catch (err: any) {
        throw new TRPCError({ code:'INTERNAL_SERVER_ERROR', message:`Failed to create Keycloak account: ${err.message}` })
      }

      const user = await ctx.prisma.user.create({
        data: {
          tenantId:   ctx.user.tenantId,
          keycloakId,
          email:      input.email,
          firstName:  input.firstName ?? null,
          lastName:   input.lastName  ?? null,
          affiliation: input.affiliation || null,
          role:       input.role,
          vendorId:   input.vendorId ?? null,
          status:     'INVITED',
        },
        select: { id:true, email:true, firstName:true, lastName:true, role:true, status:true },
      })

      await queues[QUEUES.NOTIFICATION].add(`invite-${user.id}`, {
        type:     'NOTIFICATION',
        to:       [input.email],
        template: 'USER_INVITED',
        data:     { email: input.email, role: input.role, firstName: input.firstName, tenantId: ctx.user.tenantId },
      })

      return user
    }),

  updateUserRole: chiefEditorProcedure
    .input(z.object({
      userId: z.string().uuid(),
      role:   z.enum(ALL_ROLES),
    }))
    .mutation(async ({ ctx, input }) => {
      const user = await ctx.prisma.user.findFirst({
        where: { id: input.userId, tenantId: ctx.user.tenantId },
      })
      if (!user) throw new TRPCError({ code:'NOT_FOUND' })
      if (user.id === ctx.user.id) throw new TRPCError({ code:'BAD_REQUEST', message:'Cannot change your own role' })
      const keepsVendor = (VENDOR_STAFF_ROLES as readonly string[]).includes(input.role)
      await checkVendor(ctx.prisma, ctx.user.tenantId, input.role, keepsVendor ? user.vendorId : null)

      return ctx.prisma.user.update({
        where: { id: input.userId },
        data:  { role: input.role, ...(keepsVendor ? {} : { vendorId: null }) },
        select: { id:true, email:true, firstName:true, lastName:true, role:true, status:true },
      })
    }),

  // Moves a production user into (or out of) a vendor organisation. Vendor
  // staff only see the journals assigned to their vendor.
  setUserVendor: chiefEditorProcedure
    .input(z.object({ userId: z.string().uuid(), vendorId: z.string().uuid().nullable() }))
    .mutation(async ({ ctx, input }) => {
      const user = await ctx.prisma.user.findFirst({
        where: { id: input.userId, tenantId: ctx.user.tenantId },
      })
      if (!user) throw new TRPCError({ code:'NOT_FOUND' })
      await checkVendor(ctx.prisma, ctx.user.tenantId, user.role, input.vendorId)
      return ctx.prisma.user.update({
        where:  { id: input.userId },
        data:   { vendorId: input.vendorId },
        select: { id:true, vendorId:true },
      })
    }),

  // Editors record a member's institution (users can also set their own on
  // the profile page). Empty string clears it.
  updateUserAffiliation: chiefEditorProcedure
    .input(z.object({
      userId:      z.string().uuid(),
      affiliation: z.string().trim().max(200),
    }))
    .mutation(async ({ ctx, input }) => {
      const user = await ctx.prisma.user.findFirst({
        where: { id: input.userId, tenantId: ctx.user.tenantId },
      })
      if (!user) throw new TRPCError({ code:'NOT_FOUND' })
      return ctx.prisma.user.update({
        where:  { id: input.userId },
        data:   { affiliation: input.affiliation || null },
        select: { id:true, affiliation:true },
      })
    }),

  removeUser: chiefEditorProcedure
    .input(z.object({ userId: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      const user = await ctx.prisma.user.findFirst({
        where: { id: input.userId, tenantId: ctx.user.tenantId },
      })
      if (!user) throw new TRPCError({ code:'NOT_FOUND' })
      if (user.id === ctx.user.id) throw new TRPCError({ code:'BAD_REQUEST', message:'Cannot remove yourself' })

      return ctx.prisma.user.update({
        where: { id: input.userId },
        data:  { status: 'SUSPENDED' },
        select: { id:true, email:true, role:true, status:true },
      })
    }),

  resendInvite: chiefEditorProcedure
    .input(z.object({ userId: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      const user = await ctx.prisma.user.findFirst({
        where: { id: input.userId, tenantId: ctx.user.tenantId, status: 'INVITED' },
      })
      if (!user) throw new TRPCError({ code:'NOT_FOUND', message:'Invited user not found' })

      // Re-trigger Keycloak required-action email
      const { createKeycloakUser: _, deleteKeycloakUser: __ } = await import('../lib/keycloak-admin.js')
      // Call execute-actions-email directly
      try {
        const KC_URL   = process.env.KEYCLOAK_URL   ?? 'http://localhost:8080'
        const KC_REALM = process.env.KEYCLOAK_REALM ?? 'pubflow'
        const tokenRes = await fetch(`${KC_URL}/realms/master/protocol/openid-connect/token`, {
          method:  'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ grant_type:'password', client_id:'admin-cli', username:'admin', password: process.env.KEYCLOAK_ADMIN_PASSWORD ?? '' }),
        })
        const { access_token } = await tokenRes.json() as { access_token: string }
        await fetch(`${KC_URL}/admin/realms/${KC_REALM}/users/${user.keycloakId}/execute-actions-email`, {
          method:  'PUT',
          headers: { 'Content-Type':'application/json', Authorization:`Bearer ${access_token}` },
          body:    JSON.stringify(['UPDATE_PASSWORD','VERIFY_EMAIL']),
        })
      } catch (err: any) {
        throw new TRPCError({ code:'INTERNAL_SERVER_ERROR', message:`Keycloak error: ${err.message}` })
      }

      return { resent: true }
    }),
})
