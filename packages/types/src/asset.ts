import { z } from 'zod'

export const AssetTypeSchema = z.enum(['FIGURE','TABLE','SUPPLEMENTARY','GRAPHICAL_ABSTRACT','COVER'])
export type AssetType = z.infer<typeof AssetTypeSchema>

export const ColorModeSchema = z.enum(['RGB','CMYK','GRAYSCALE','LAB'])
export type ColorMode = z.infer<typeof ColorModeSchema>

export const ACCEPTED_IMAGE_TYPES = [
  'image/jpeg','image/png','image/tiff','image/webp',
  'image/svg+xml','application/postscript','application/pdf',
] as const

export const MAX_ASSET_SIZE_MB = 100

// Artwork (figures, tables, cover, graphical abstract): images, plus vector
// formats and PDF.
export const ARTWORK_MIME_TYPES: Record<string, string> = {
  'image/jpeg': 'JPEG', 'image/png': 'PNG', 'image/tiff': 'TIFF', 'image/gif': 'GIF',
  'image/webp': 'WebP', 'image/svg+xml': 'SVG', 'image/x-eps': 'EPS',
  'application/postscript': 'EPS', 'application/pdf': 'PDF',
}

// Supplementary material is whatever accompanies the paper — data, code,
// media, extra documents — not just images. It used to share the artwork
// list, so a dataset (.xlsx/.csv) was refused as "not a supported image".
export const SUPPLEMENTARY_MIME_TYPES: Record<string, string> = {
  ...ARTWORK_MIME_TYPES,
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'Excel',
  'application/vnd.ms-excel': 'Excel (.xls)',
  'application/vnd.oasis.opendocument.spreadsheet': 'OpenDocument spreadsheet',
  'text/csv': 'CSV', 'application/json': 'JSON', 'text/plain': 'Text', 'text/markdown': 'Markdown',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'Word',
  'application/msword': 'Word (.doc)', 'application/vnd.oasis.opendocument.text': 'OpenDocument text',
  'application/zip': 'ZIP', 'application/x-zip-compressed': 'ZIP',
  'video/mp4': 'MP4 video', 'audio/mpeg': 'MP3 audio',
}

export function acceptedAssetMimeTypes(assetType: AssetType): Record<string, string> {
  return assetType === 'SUPPLEMENTARY' ? SUPPLEMENTARY_MIME_TYPES : ARTWORK_MIME_TYPES
}

// Browsers often leave File.type empty (or vague) for these, so the
// extension decides.
export const ASSET_EXTENSION_MIME: Record<string, string> = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', tif: 'image/tiff', tiff: 'image/tiff',
  gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', eps: 'application/postscript',
  ps: 'application/postscript', pdf: 'application/pdf',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', xls: 'application/vnd.ms-excel',
  ods: 'application/vnd.oasis.opendocument.spreadsheet', csv: 'text/csv', json: 'application/json',
  txt: 'text/plain', md: 'text/markdown',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  doc: 'application/msword', odt: 'application/vnd.oasis.opendocument.text',
  zip: 'application/zip', mp4: 'video/mp4', mp3: 'audio/mpeg',
}

// Asset types that get the automated artwork QA (DPI, colour mode,
// thumbnail). Supplementary files never do — the image service can't read
// a PDF or a spreadsheet, so they used to come back "Rejected".
export const ARTWORK_QA_ASSET_TYPES: AssetType[] = ['FIGURE', 'TABLE', 'GRAPHICAL_ABSTRACT', 'COVER']
// Pictures made of pixels, which have a resolution to check.
export const RASTER_MIME_TYPES = ['image/jpeg', 'image/png', 'image/tiff', 'image/gif', 'image/webp']
// Drawings. The image bot converts these to PDF and checks fonts, thin
// lines and pictures placed inside.
export const VECTOR_MIME_TYPES: Record<string, 'svg' | 'eps' | 'pdf'> = {
  'image/svg+xml': 'svg', 'image/x-eps': 'eps', 'application/postscript': 'eps', 'application/pdf': 'pdf',
}
export const CHECKED_ARTWORK_MIME_TYPES = [...RASTER_MIME_TYPES, ...Object.keys(VECTOR_MIME_TYPES)]
