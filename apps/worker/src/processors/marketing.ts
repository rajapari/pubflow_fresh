// ── Promotion & accessibility bots (Phase D) ─────────────
// One processor, three job kinds routed on data.type:
//   ALT_TEXT  — vision AI drafts accessibility alt-text for a visual asset;
//               only fills Asset.altText when the author left it empty, and
//               marks the draft in Asset.metadata so the UI can show
//               "AI draft — review me". (Stage 7; lives here because it
//               shares the AI content-generation machinery.)
//   PROMO_KIT — on publish: plain-language lay summary, platform-sized
//               social-post drafts, and SEO/Scholar meta tags →
//               Submission.promoKit. Drafts only; humans post.
//   ARCHIVAL  — deposit seam (DOAJ/Portico/LOCKSS); records exactly why it
//               did not run until credentials are configured.
// Every AI path degrades to a 'skipped' report without an Anthropic API key
// (ANTHROPIC_API_KEY_DEV / ANTHROPIC_API_KEY_PROD).
import type { Job } from 'bullmq'
import type { Prisma } from '@pubflow/db'
import { MarketingJobSchema, adapterMode, archiveMock, articleUrl, doajMock, runIntegration, INTEGRATION_SERVICES } from '@pubflow/types'
import { prisma } from '../lib/prisma.js'
import { downloadFromMinio } from '../lib/storage.js'
import { aiEnabled, aiJSON, aiMocked, AI_MOCK_NOTE } from '../lib/ai.js'

type Report = Record<string, unknown>

// ── ALT_TEXT ─────────────────────────────────────────────

const VISION_MIME = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
const MAX_IMAGE_BYTES = 5 * 1024 * 1024

// What the bytes actually are: the stored type describes the author's upload,
// not the PNG preview made from it, and the AI refuses a mismatch.
function sniffVisionType(b: Buffer): string | null {
  if (b.length < 12) return null
  if (b.readUInt32BE(0) === 0x89504e47) return 'image/png'
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg'
  if (b.toString('latin1', 0, 4) === 'GIF8') return 'image/gif'
  if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'image/webp'
  return null
}

/** The original if the AI can read it, otherwise the preview (e.g. a TIFF). */
async function loadForVision(keys: (string | null)[]): Promise<{ mediaType: string; base64: string } | null> {
  for (const key of keys) {
    if (!key) continue
    const buf = await downloadFromMinio(key)
    const mediaType = sniffVisionType(buf)
    if (mediaType && buf.length <= MAX_IMAGE_BYTES) return { mediaType, base64: buf.toString('base64') }
  }
  return null
}

async function runAltText(submissionId: string, assetId: string): Promise<Report> {
  const asset = await prisma.asset.findUniqueOrThrow({
    where: { id: assetId },
    select: {
      altText: true, mimeType: true, minioKey: true, minioKeyProcessed: true,
      figureLabel: true, caption: true, assetType: true,
    },
  })

  if (asset.altText && asset.altText.trim()) {
    return { status: 'skipped', reason: 'Author already provided alt-text' }
  }
  if (!aiEnabled()) {
    return { status: 'skipped', reason: 'AI not configured — alt-text drafting requires an Anthropic API key' }
  }
  // Vector artwork has no preview; don't download it just to look.
  const originalUsable = VISION_MIME.has(asset.mimeType.toLowerCase())
  if (!originalUsable && !asset.minioKeyProcessed) {
    return { status: 'skipped', reason: `No viewable image (${asset.mimeType})` }
  }
  const image = await loadForVision([originalUsable ? asset.minioKey : null, asset.minioKeyProcessed])
  if (!image) return { status: 'skipped', reason: 'No viewable image under 5 MB' }

  const sub = await prisma.submission.findUniqueOrThrow({
    where: { id: submissionId }, select: { title: true },
  })
  const context = [
    asset.figureLabel && `Figure label: ${asset.figureLabel}`,
    asset.caption && `Caption: ${asset.caption}`,
    `From the article: "${sub.title}"`,
    `Asset role: ${asset.assetType}`,
  ].filter(Boolean).join('\n')

  const r = await aiJSON<{ altText: string; longDescription?: string }>(
    `Write accessibility alt-text for this scholarly figure.\n${context}\n\n` +
    `Rules: describe what is VISIBLE and its takeaway, ≤ 250 characters, no ` +
    `"image of"/"figure showing" preamble, no invented data values. JSON: ` +
    `{"altText": string, "longDescription": string (2-3 sentences for complex figures, else omit)}`,
    {
      system: 'You write WCAG-compliant alt-text for scientific figures. Draft for human review.',
      maxTokens: 600,
      images: [image],
      mock: { altText: 'Mock alt-text: no AI was called. A drafted description of this figure would appear here.' },
    },
  )
  if (!r?.altText?.trim()) return { status: 'error', error: 'AI returned no altText' }

  const altText = r.altText.trim().slice(0, 250)
  // A mock draft is shown in the report only: the figure's alt-text field
  // is what readers get, and a placeholder there would block a real draft.
  if (aiMocked()) return { status: 'done', mock: true, altText, reason: `${AI_MOCK_NOTE} Not saved to the figure.` }
  // Re-read: the image check may have saved its results while the AI worked,
  // and the author may have written their own text.
  const now = await prisma.asset.findUniqueOrThrow({ where: { id: assetId }, select: { altText: true, metadata: true } })
  if (now.altText?.trim()) return { status: 'skipped', reason: 'Author already provided alt-text' }
  await prisma.asset.update({
    where: { id: assetId },
    data: {
      altText,
      metadata: {
        ...(now.metadata as Record<string, unknown> ?? {}),
        altTextDraft: {
          source: 'ai', needsReview: true,
          longDescription: r.longDescription ?? null,
          draftedAt: new Date().toISOString(),
        },
      } as Prisma.InputJsonValue,
    },
  })
  return { status: 'done', altText }
}

// ── PROMO_KIT ────────────────────────────────────────────

/** Deterministic Highwire/Scholar + Dublin Core tags — no AI involved. */
export function buildSeoTags(sub: {
  title: string
  abstract: string | null
  keywords: string[]
  doi: string | null
  publishedAt: Date | null
  authorNames: string[]
  publicationTitle: string
  issn: string | null
}): Array<{ name: string; content: string }> {
  const tags: Array<{ name: string; content: string }> = [
    { name: 'citation_title', content: sub.title },
    { name: 'citation_journal_title', content: sub.publicationTitle },
    ...sub.authorNames.map((a) => ({ name: 'citation_author', content: a })),
    { name: 'DC.title', content: sub.title },
    ...sub.keywords.map((k) => ({ name: 'citation_keywords', content: k })),
  ]
  if (sub.issn) tags.push({ name: 'citation_issn', content: sub.issn })
  if (sub.doi) tags.push({ name: 'citation_doi', content: sub.doi })
  if (sub.abstract) tags.push({ name: 'description', content: sub.abstract.slice(0, 300) })
  if (sub.publishedAt) {
    tags.push({ name: 'citation_publication_date', content: sub.publishedAt.toISOString().slice(0, 10) })
  }
  return tags
}

interface PromoDrafts {
  laySummary: string
  posts: { x: string; linkedin: string; bluesky: string; mastodon: string }
  pressHeadline: string
}

async function runPromoKit(submissionId: string): Promise<Report> {
  const sub = await prisma.submission.findUniqueOrThrow({
    where: { id: submissionId },
    include: {
      author: { select: { firstName: true, lastName: true } },
      publication: { select: { title: true, issn: true } },
      assets: {
        where: { assetType: 'GRAPHICAL_ABSTRACT' },
        select: { id: true, minioKey: true },
        take: 1,
      },
    },
  })

  const authorNames = [
    [sub.author.firstName, sub.author.lastName].filter(Boolean).join(' '),
    ...(Array.isArray(sub.coAuthors)
      ? (sub.coAuthors as Array<{ name?: string }>).map((c) => c.name).filter((n): n is string => !!n)
      : []),
  ].filter(Boolean)

  // SEO tags are deterministic and always produced.
  const seoTags = buildSeoTags({
    title: sub.title, abstract: sub.abstract, keywords: sub.keywords,
    doi: sub.doi, publishedAt: sub.publishedAt, authorNames,
    publicationTitle: sub.publication.title, issn: sub.publication.issn,
  })

  const kit: Report = {
    seoTags,
    graphicalAbstractAssetId: sub.assets[0]?.id ?? null,
  }

  if (!aiEnabled()) {
    return { status: 'partial', ...kit, drafts: null, reason: 'AI not configured — SEO tags only' }
  }
  try {
    const link = sub.doi ? `https://doi.org/${sub.doi}` : '[link]'
    const drafts = await aiJSON<PromoDrafts>(
      `Article: "${sub.title}" in ${sub.publication.title}.\nAuthors: ${authorNames.join(', ')}\n` +
      `Abstract: ${sub.abstract ?? '(none)'}\nKeywords: ${sub.keywords.join(', ')}\nLink: ${link}\n\n` +
      `Produce: (1) a lay summary (~120 words, general audience, no hype, no invented ` +
      `results); (2) social drafts each ending with the link — x ≤ 260 chars, ` +
      `bluesky ≤ 280, mastodon ≤ 480, linkedin 2 short paragraphs; (3) a press ` +
      `headline ≤ 12 words. JSON: {"laySummary":string,"posts":{"x":string,` +
      `"linkedin":string,"bluesky":string,"mastodon":string},"pressHeadline":string}`,
      {
        system: 'You draft accurate, restrained science-communication copy for human review before posting.', maxTokens: 2000,
        mock: {
          laySummary: AI_MOCK_NOTE,
          // OBS-37: each draft says it's a mock, not only the lay summary.
          posts: { x: `[Mock post: no AI was called] ${link}`, linkedin: `[Mock post: no AI was called]\n\n${link}`, bluesky: `[Mock post: no AI was called] ${link}`, mastodon: `[Mock post: no AI was called] ${link}` },
          pressHeadline: 'Mock headline',
        },
      },
    )
    return { status: 'done', ...kit, drafts, ...(aiMocked() ? { mock: true } : {}) }
  } catch (err) {
    return { status: 'partial', ...kit, drafts: null, error: String(err) }
  }
}

// ── ARCHIVAL ─────────────────────────────────────────────

// Each archive goes through the adapter layer (X3). Only mock deliveries
// exist until I3 builds the packages and real deliveries: shipping untested
// deposits of real articles to external archives is not acceptable, so a
// live setting fails loudly instead, and a live site without one does nothing.
async function runArchival(submissionId: string): Promise<Report> {
  const sub = await prisma.submission.findUniqueOrThrow({
    where: { id: submissionId },
    select: { id: true, title: true, doi: true, tenantId: true, tenant: { select: { slug: true } }, publication: { select: { issn: true } } },
  })
  const jats = await prisma.output.findFirst({ where: { submissionId, format: 'JATS_XML', status: 'COMPLETED' }, orderBy: { createdAt: 'desc' } })
  let jatsXml: string | null = null
  const loadJats = async () => (jatsXml ??= jats ? (await downloadFromMinio(jats.minioKey)).toString('utf8') : null)

  const targets = []
  for (const name of ['doaj', 'portico', 'clockss'] as const) {
    const configured = INTEGRATION_SERVICES[name].credentials.every(k => Boolean(process.env[k]))
    const mode = adapterMode(name, { tenantSlug: sub.tenant.slug, configured })
    const base = { name, configured, mode }
    if (mode === 'off') { targets.push({ ...base, status: 'skipped', reason: 'Not set up' }); continue }
    let deliver: () => Promise<{ ref: string }>
    if (name === 'doaj') {
      const appUrl = process.env.APP_URL
      if (!appUrl) { targets.push({ ...base, status: 'skipped', reason: 'APP_URL is not set, so there is no article address to register' }); continue }
      deliver = () => doajMock.createArticle({ title: sub.title, doi: sub.doi, issn: sub.publication.issn, url: articleUrl(appUrl, sub.tenant.slug, sub) }).then(r => ({ ref: r.id }))
    } else {
      if (!(await loadJats())) { targets.push({ ...base, status: 'skipped', reason: 'No JATS XML yet' }); continue }
      deliver = () => archiveMock.deliver(name, jatsXml!, sub.id).then(r => ({ ref: r.receipt }))
    }
    const r = await runIntegration(prisma, {
      service: name, operation: 'deposit', tenantId: sub.tenantId,
      subject: { type: 'submission', id: sub.id }, adapter: { tenantSlug: sub.tenant.slug, configured },
      ref: x => x.ref,
    }, { mock: deliver })
    targets.push(r.ok
      ? { ...base, status: 'delivered', ref: r.result.ref }
      : { ...base, status: 'failed', error: r.mode === 'off' ? 'off' : r.error })
  }

  const ran = targets.filter(t => t.status !== 'skipped')
  return {
    status: !ran.length ? 'skipped' : ran.every(t => t.status === 'delivered') ? 'done' : 'partial',
    ...(ran.length && ran.every(t => t.mode === 'mock') ? { reason: 'Mock deliveries only: nothing was sent to the archives' } : {}),
    targets,
  }
}

// ── Router ───────────────────────────────────────────────

async function save(
  submissionId: string,
  field: 'promoKit' | 'archivalReport' | null,
  report: Report,
  note: string,
) {
  const stamped = { ...report, ranAt: new Date().toISOString() }
  if (field) {
    await prisma.submission.update({
      where: { id: submissionId },
      data: { [field]: stamped as Prisma.InputJsonValue },
    })
  }
  const sub = await prisma.submission.findUniqueOrThrow({
    where: { id: submissionId }, select: { status: true },
  })
  await prisma.workflowLog.create({
    data: {
      submissionId, toStatus: sub.status, performedBy: 'SYSTEM', note,
      metadata: stamped as Prisma.InputJsonValue,
    },
  })
  return stamped
}

export async function marketingProcessor(job: Job) {
  const d = MarketingJobSchema.parse(job.data)
  switch (d.type) {
    case 'ALT_TEXT':
      return save(d.submissionId, null,
        await runAltText(d.submissionId, d.assetId), 'Alt-text draft')
    case 'PROMO_KIT':
      return save(d.submissionId, 'promoKit',
        await runPromoKit(d.submissionId), 'Promotion kit generated')
    case 'ARCHIVAL':
      return save(d.submissionId, 'archivalReport',
        await runArchival(d.submissionId), 'Archival deposit check')
  }
}
