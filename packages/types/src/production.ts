// ── Publisher / journal production settings ──────────────────────────────
// Stored in ProductionProfile.settings as { [section]: values }. A publisher
// profile sets defaults for all its journals; a journal profile holds only
// the sections it overrides. Effective settings for a journal are, section
// by section: journal → publisher → DEFAULT_PRODUCTION_SETTINGS.
//
// The defaults reproduce how the bots behaved before these settings existed
// (300 dpi for all artwork, RGB accepted, a missing PDF/X OutputIntent only
// a warning, Pandoc's archiving JATS, every licence offered), so nothing
// changes for a journal until someone opts in to stricter rules.
import { z } from 'zod'

export const LICENSE_TYPES = [
  'CC_BY', 'CC_BY_SA', 'CC_BY_NC', 'CC_BY_NC_ND', 'CC_BY_ND', 'CC0', 'ALL_RIGHTS_RESERVED',
] as const
export type LicenseTypeValue = typeof LICENSE_TYPES[number]

export const LICENSE_INFO: Record<LicenseTypeValue, { label: string; url: string | null }> = {
  CC_BY:               { label: 'CC BY 4.0',       url: 'https://creativecommons.org/licenses/by/4.0/' },
  CC_BY_SA:            { label: 'CC BY-SA 4.0',    url: 'https://creativecommons.org/licenses/by-sa/4.0/' },
  CC_BY_NC:            { label: 'CC BY-NC 4.0',    url: 'https://creativecommons.org/licenses/by-nc/4.0/' },
  CC_BY_NC_ND:         { label: 'CC BY-NC-ND 4.0', url: 'https://creativecommons.org/licenses/by-nc-nd/4.0/' },
  CC_BY_ND:            { label: 'CC BY-ND 4.0',    url: 'https://creativecommons.org/licenses/by-nd/4.0/' },
  CC0:                 { label: 'CC0 1.0 (public domain)', url: 'https://creativecommons.org/publicdomain/zero/1.0/' },
  ALL_RIGHTS_RESERVED: { label: 'All rights reserved', url: null },
}

// Output-intent colour profiles. `match` are lowercase fragments looked for
// in a PDF's OutputConditionIdentifier / profile name (heuristic, so a
// mismatch is reported as a warning, never a failure).
export const ICC_PROFILES = [
  { key: 'FOGRA39',    label: 'Coated FOGRA39 (ISO Coated v2) — Europe, coated paper',  match: ['fogra39', 'fogra 39', 'iso coated v2'] },
  { key: 'FOGRA51',    label: 'PSO Coated v3 (FOGRA51) — Europe, coated paper',         match: ['fogra51', 'fogra 51', 'pso coated v3'] },
  { key: 'FOGRA52',    label: 'PSO Uncoated v3 (FOGRA52) — Europe, uncoated paper',     match: ['fogra52', 'fogra 52', 'pso uncoated v3'] },
  { key: 'GRACOL2013', label: 'GRACoL 2013 (CRPC6) — US, sheet-fed coated',             match: ['gracol', 'crpc6'] },
  { key: 'SWOP',       label: 'U.S. Web Coated (SWOP) v2 — US, web offset',             match: ['swop', 'cgats tr 001', 'cgats tr001', 'tr001'] },
  { key: 'JAPAN2001',  label: 'Japan Color 2001 Coated',                               match: ['japan color 2001', 'japancolor2001', 'jc200103'] },
  { key: 'CUSTOM',     label: 'Custom profile (uploaded ICC file)',                     match: [] },
] as const
export type IccProfileKey = typeof ICC_PROFILES[number]['key']
const ICC_KEYS = ICC_PROFILES.map(p => p.key) as [IccProfileKey, ...IccProfileKey[]]

export const ARTWORK_FORMATS = ['TIFF', 'JPEG', 'PNG', 'EPS', 'PDF', 'SVG'] as const

const dpi = z.number().int().min(72).max(2400)
const fontId = z.string().uuid().nullable()

export const ProductionSectionSchemas = {
  colour: z.object({
    // CMYK_REQUIRED: print artwork must be CMYK (or greyscale); RGB figures
    // are sent back. RGB_ACCEPTED: the typesetter converts at output.
    printColour: z.enum(['CMYK_REQUIRED', 'RGB_ACCEPTED']),
    iccProfile: z.enum(ICC_KEYS),
    customIccFileId: z.string().uuid().nullable(),
  }),
  artwork: z.object({
    photoMinDpi: dpi,     // photographs / colour & greyscale images
    lineArtMinDpi: dpi,   // 1-bit (black & white bitmap) line art
    acceptedFormats: z.array(z.enum(ARTWORK_FORMATS)).min(1),
  }),
  page: z.object({
    trimWidthMm: z.number().min(50).max(1000),
    trimHeightMm: z.number().min(50).max(1000),
    bleedMm: z.number().min(0).max(20),
  }),
  preflight: z.object({
    pdfxStandard: z.enum(['NONE', 'PDF_X_1A', 'PDF_X_3', 'PDF_X_4']),
    // REQUIRED: a print PDF without an OutputIntent fails preflight.
    outputIntent: z.enum(['REQUIRED', 'RECOMMENDED']),
    checkTrimSize: z.boolean(),
    requireBleed: z.boolean(),
    // Effective resolution of images placed in the PDF; 0 = not checked.
    minImageDpi: z.number().int().min(0).max(2400),
  }),
  validation: z.object({
    jatsFlavour: z.enum(['archiving', 'publishing', 'articleauthoring']),
    // Warnings (not just errors) from the JATS/EPUB checks block publishing.
    warningsBlockPublishing: z.boolean(),
    requireLicenseInXml: z.boolean(),
    requireEpubAccessibility: z.boolean(),
  }),
  licence: z.object({
    allowed: z.array(z.enum(LICENSE_TYPES)).min(1),
    defaultLicence: z.enum(LICENSE_TYPES).nullable(),
    copyrightHolder: z.enum(['AUTHORS', 'PUBLISHER', 'CUSTOM']),
    customHolder: z.string().trim().max(200),
  }).superRefine((v, ctx) => {
    if (v.defaultLicence && !v.allowed.includes(v.defaultLicence))
      ctx.addIssue({ code: 'custom', path: ['defaultLicence'], message: 'The default licence must be one of the offered licences' })
    if (v.copyrightHolder === 'CUSTOM' && !v.customHolder)
      ctx.addIssue({ code: 'custom', path: ['customHolder'], message: 'Enter the copyright holder' })
  }),
  typography: z.object({
    // SetupFile ids (kind FONT) for the body text when articles are
    // typeset from Word/ODT/Markdown with LaTeX. Unset = engine default.
    bodyRegular: fontId,
    bodyBold: fontId,
    bodyItalic: fontId,
    bodyBoldItalic: fontId,
  }),
} as const

export type ProductionSection = keyof typeof ProductionSectionSchemas
export const PRODUCTION_SECTIONS = Object.keys(ProductionSectionSchemas) as ProductionSection[]

export type ProductionSettings = {
  [K in ProductionSection]: z.infer<typeof ProductionSectionSchemas[K]>
}

export const PRODUCTION_SECTION_LABELS: Record<ProductionSection, string> = {
  colour: 'Colour & CMYK',
  artwork: 'Artwork requirements',
  page: 'Page size & bleed',
  preflight: 'PDF preflight',
  validation: 'XML & EPUB validation',
  licence: 'Licence & copyright',
  typography: 'Typography (fonts)',
}

export const DEFAULT_PRODUCTION_SETTINGS: ProductionSettings = {
  colour: { printColour: 'RGB_ACCEPTED', iccProfile: 'FOGRA39', customIccFileId: null },
  artwork: { photoMinDpi: 300, lineArtMinDpi: 300, acceptedFormats: ['TIFF', 'JPEG', 'PNG', 'EPS', 'PDF', 'SVG'] },
  page: { trimWidthMm: 210, trimHeightMm: 297, bleedMm: 3 },
  preflight: { pdfxStandard: 'NONE', outputIntent: 'RECOMMENDED', checkTrimSize: false, requireBleed: false, minImageDpi: 0 },
  validation: { jatsFlavour: 'archiving', warningsBlockPublishing: false, requireLicenseInXml: false, requireEpubAccessibility: false },
  licence: { allowed: [...LICENSE_TYPES], defaultLicence: null, copyrightHolder: 'AUTHORS', customHolder: '' },
  typography: { bodyRegular: null, bodyBold: null, bodyItalic: null, bodyBoldItalic: null },
}

export type SettingSource = 'journal' | 'publisher' | 'default'

/** The valid sections of a stored profile; anything malformed is dropped
 *  (so a bad row can only ever fall back to the level above, never crash a bot). */
export function storedSections(raw: unknown): Partial<ProductionSettings> {
  const out: Partial<Record<ProductionSection, unknown>> = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out as Partial<ProductionSettings>
  for (const key of PRODUCTION_SECTIONS) {
    const value = (raw as Record<string, unknown>)[key]
    if (value === undefined) continue
    const parsed = ProductionSectionSchemas[key].safeParse(value)
    if (parsed.success) out[key] = parsed.data
  }
  return out as Partial<ProductionSettings>
}

export function mergeProductionSettings(publisherRaw: unknown, journalRaw: unknown): {
  settings: ProductionSettings
  source: Record<ProductionSection, SettingSource>
} {
  const pub = storedSections(publisherRaw)
  const jrn = storedSections(journalRaw)
  const settings = {} as Record<ProductionSection, unknown>
  const source = {} as Record<ProductionSection, SettingSource>
  for (const key of PRODUCTION_SECTIONS) {
    if (jrn[key]) { settings[key] = jrn[key]; source[key] = 'journal' }
    else if (pub[key]) { settings[key] = pub[key]; source[key] = 'publisher' }
    else { settings[key] = DEFAULT_PRODUCTION_SETTINGS[key]; source[key] = 'default' }
  }
  return { settings: settings as ProductionSettings, source }
}

/** Copyright statement for an article, e.g. "© 2026 The Authors". */
export function copyrightStatement(
  licence: ProductionSettings['licence'], year: number, publisherName: string | null,
): { holder: string; statement: string } {
  const holder = licence.copyrightHolder === 'AUTHORS' ? 'The Authors'
    : licence.copyrightHolder === 'PUBLISHER' ? (publisherName || 'The Publisher')
    : licence.customHolder
  return { holder, statement: `© ${year} ${holder}` }
}

// Typical thickness of one leaf, for working out a spine. Mills differ: the
// printer's own figure wins.
export const PAPER_STOCKS = [
  { label: '80 gsm uncoated', caliperUm: 104 },
  { label: '90 gsm uncoated', caliperUm: 115 },
  { label: '100 gsm uncoated', caliperUm: 127 },
  { label: '90 gsm silk', caliperUm: 76 },
  { label: '115 gsm silk', caliperUm: 100 },
  { label: '130 gsm gloss', caliperUm: 101 },
] as const
