// Inviting someone into an organisation: a Keycloak account (which emails
// them to set a password), a PubFlow user waiting for their first sign-in,
// and PubFlow's own invitation email. Used by the people page and by
// structure import (X4).
import type { Queue } from 'bullmq'
import type { PrismaClient, UserRole } from '@pubflow/db'
import { QUEUES, type QueueName } from '@pubflow/types'
import { createKeycloakUser } from './keycloak-admin.js'

// Tests swap createUser so they never make real Keycloak accounts.
export const accountProvider = { createUser: createKeycloakUser }

export async function inviteAccount(
  prisma: PrismaClient,
  queues: Record<QueueName, Queue>,
  tenantId: string,
  p: { email: string; role: UserRole; firstName?: string | null; lastName?: string | null; affiliation?: string | null; vendorId?: string | null; orcid?: string | null },
) {
  const keycloakId = await accountProvider.createUser(p.email)
  const user = await prisma.user.create({
    data: {
      tenantId, keycloakId, email: p.email,
      firstName: p.firstName ?? null, lastName: p.lastName ?? null,
      affiliation: p.affiliation || null, orcid: p.orcid ?? null,
      role: p.role, vendorId: p.vendorId ?? null, status: 'INVITED',
    },
    select: { id: true, email: true, firstName: true, lastName: true, role: true, status: true },
  })
  await queues[QUEUES.NOTIFICATION].add(`invite-${user.id}`, {
    type: 'NOTIFICATION', to: [p.email], template: 'USER_INVITED',
    data: { email: p.email, role: p.role, firstName: p.firstName ?? undefined, tenantId },
  })
  return user
}
