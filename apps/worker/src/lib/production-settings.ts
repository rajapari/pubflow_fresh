// Effective production settings for the journal a submission belongs to —
// journal overrides, then its publisher's settings, then built-in defaults
// (packages/types/src/production.ts). Bots read these at run time, so a
// change in Publisher Setup applies to the next check without re-queuing.
import { mergeProductionSettings, type ProductionSettings, type SettingSource, type ProductionSection } from '@pubflow/types'
import { prisma } from './prisma.js'

export interface SubmissionProduction {
  settings: ProductionSettings
  source: Record<ProductionSection, SettingSource>
  publicationId: string
  publisherId: string | null
  publisherName: string | null
}

export async function settingsForSubmission(submissionId: string): Promise<SubmissionProduction> {
  const { publicationId } = await prisma.submission.findUniqueOrThrow({ where: { id: submissionId }, select: { publicationId: true } })
  return settingsForPublication(publicationId)
}

export async function settingsForPublication(publicationId: string): Promise<SubmissionProduction> {
  const pub = await prisma.publication.findUniqueOrThrow({
    where: { id: publicationId },
    select: {
      id: true,
      productionProfile: { select: { settings: true } },
      publisher: { select: { id: true, name: true, productionProfile: { select: { settings: true } } } },
    },
  })
  const { settings, source } = mergeProductionSettings(pub.publisher?.productionProfile?.settings, pub.productionProfile?.settings)
  return {
    settings, source,
    publicationId: pub.id,
    publisherId: pub.publisher?.id ?? null,
    publisherName: pub.publisher?.name ?? null,
  }
}

// Uploaded font filenames become typesetting file names: keep them to
// characters that are safe both as paths and inside fontspec options.
export const safeFontName = (filename: string) => filename.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '')
