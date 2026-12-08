// Content checks for uploaded files. The browser only checks the file *name*
// and size, so an empty .docx, a JPEG renamed to .docx or a truncated Word
// file used to be stored as the manuscript without complaint. These look at
// the actual bytes — the first/last bytes and, for ZIP-based formats, the
// archive directory — via ranged reads, never the whole upload.
import type { Client } from 'minio'

export interface ByteReader {
  size: number
  read(offset: number, length: number): Promise<Buffer>
}

export function bufferReader(buf: Buffer): ByteReader {
  return { size: buf.length, read: async (offset, length) => buf.subarray(offset, offset + length) }
}

export function minioReader(client: Client, bucket: string, key: string, size: number): ByteReader {
  return {
    size,
    read: async (offset, length) => {
      if (length <= 0) return Buffer.alloc(0)
      const stream = await client.getPartialObject(bucket, key, offset, length)
      const chunks: Buffer[] = []
      for await (const chunk of stream) chunks.push(chunk as Buffer)
      return Buffer.concat(chunks)
    },
  }
}

export type Verdict = { ok: true } | { ok: false; message: string }
const ok: Verdict = { ok: true }
const fail = (message: string): Verdict => ({ ok: false, message })

// ── What a file actually is, from its first bytes ─────────────────────────
type Kind =
  | 'jpeg' | 'png' | 'gif' | 'webp' | 'tiff' | 'bmp' | 'pdf' | 'zip' | 'ole'
  | '7z' | 'rar' | 'gzip' | 'rtf' | 'eps' | 'mp4' | 'mp3'

const KIND_DESC: Record<Kind, string> = {
  jpeg: 'a JPEG image', png: 'a PNG image', gif: 'a GIF image', webp: 'a WebP image',
  tiff: 'a TIFF image', bmp: 'a BMP image', pdf: 'a PDF', zip: 'a ZIP-based file',
  ole: 'an old-format Office file (.doc/.xls)', '7z': 'a 7-Zip archive', rar: 'a RAR archive',
  gzip: 'a gzip archive', rtf: 'a Rich Text file', eps: 'a PostScript/EPS file',
  mp4: 'an MP4 video', mp3: 'an MP3 audio file',
}

export function sniff(head: Buffer): Kind | null {
  const hex = head.subarray(0, 12).toString('hex')
  const ascii = head.subarray(0, 12).toString('latin1')
  if (hex.startsWith('ffd8ff')) return 'jpeg'
  if (hex.startsWith('89504e470d0a1a0a')) return 'png'
  if (ascii.startsWith('GIF87a') || ascii.startsWith('GIF89a')) return 'gif'
  if (ascii.startsWith('RIFF') && ascii.slice(8, 12) === 'WEBP') return 'webp'
  if (hex.startsWith('49492a00') || hex.startsWith('4d4d002a')) return 'tiff'
  if (ascii.startsWith('BM')) return 'bmp'
  if (ascii.startsWith('%PDF-')) return 'pdf'
  if (hex.startsWith('504b0304') || hex.startsWith('504b0506')) return 'zip'
  if (hex.startsWith('d0cf11e0a1b11ae1')) return 'ole'
  if (hex.startsWith('377abcaf271c')) return '7z'
  if (ascii.startsWith('Rar!')) return 'rar'
  if (hex.startsWith('1f8b')) return 'gzip'
  if (ascii.startsWith('{\\rtf')) return 'rtf'
  if (ascii.startsWith('%!PS') || hex.startsWith('c5d0d3c6')) return 'eps'
  if (ascii.slice(4, 8) === 'ftyp') return 'mp4'
  if (ascii.startsWith('ID3') || /^fff[23ab]/.test(hex)) return 'mp3'
  return null
}

function isText(buf: Buffer): boolean {
  return !buf.includes(0)
}

function mismatch(expected: string, head: Buffer, fallback: string): Verdict {
  const kind = sniff(head)
  return fail(kind
    ? `This file should be ${expected}, but its contents are ${KIND_DESC[kind]}. Upload the actual ${fallback}.`
    : `This file isn't ${expected}. Upload the actual ${fallback}.`)
}

// ── ZIP directory listing (DOCX/ODT/XLSX are ZIPs) ─────────────────────────
// Returns the entry names, or null when the archive is damaged or truncated —
// a cut-off upload loses the directory at the end of the file.
export async function listZipEntries(r: ByteReader): Promise<string[] | null> {
  const tailLen = Math.min(r.size, 65_557) // 22-byte record + up to 64 KiB comment
  const tail = await r.read(r.size - tailLen, tailLen)
  let eocd = -1
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) === 0x06054b50) { eocd = i; break }
  }
  if (eocd < 0) return null
  const entries = tail.readUInt16LE(eocd + 10)
  const cdSize = tail.readUInt32LE(eocd + 12)
  const cdOffset = tail.readUInt32LE(eocd + 16)
  if (cdOffset === 0xffffffff || cdSize === 0xffffffff) return [] // ZIP64: too big to list cheaply
  if (cdOffset + cdSize > r.size || cdSize > 16 * 1024 * 1024) return null
  const cd = await r.read(cdOffset, cdSize)
  const names: string[] = []
  let p = 0
  for (let n = 0; n < entries && p + 46 <= cd.length; n++) {
    if (cd.readUInt32LE(p) !== 0x02014b50) return null
    const nameLen = cd.readUInt16LE(p + 28)
    const extraLen = cd.readUInt16LE(p + 30)
    const commentLen = cd.readUInt16LE(p + 32)
    names.push(cd.subarray(p + 46, p + 46 + nameLen).toString('utf8'))
    p += 46 + nameLen + extraLen + commentLen
  }
  return names
}

// ── Manuscripts ────────────────────────────────────────────────────────────
export type ManuscriptKind = 'docx' | 'doc' | 'odt' | 'rtf' | 'latex' | 'markdown' | 'pdf' | 'zip' | '7z'

const MANUSCRIPT_IN_ARCHIVE = /\.(tex|docx|doc|odt|rtf|md|markdown|pdf)$/i

export async function checkManuscript(r: ByteReader, kind: ManuscriptKind): Promise<Verdict> {
  if (r.size === 0) return fail('The file is empty.')
  const head = await r.read(0, Math.min(r.size, 4096))

  switch (kind) {
    case 'docx': {
      if (sniff(head) !== 'zip') return mismatch('a Word document (.docx)', head, 'Word document')
      const names = await listZipEntries(r)
      if (!names) return fail('The Word document is damaged or incomplete. Re-save it and upload it again.')
      if (names.some(n => n === 'word/vbaProject.bin'))
        return fail('Macro-enabled Word files can\'t be accepted. Save the manuscript as a regular .docx and upload it again.')
      if (names.length && !names.includes('word/document.xml')) {
        if (names.includes('xl/workbook.xml')) return fail('This is an Excel spreadsheet, not a Word document.')
        if (names.includes('ppt/presentation.xml')) return fail('This is a PowerPoint file, not a Word document.')
        return fail('This file isn\'t a Word document. Upload the manuscript as .docx.')
      }
      return ok
    }
    case 'doc':
      return sniff(head) === 'ole' ? ok : mismatch('a Word document (.doc)', head, 'Word document')
    case 'odt': {
      if (sniff(head) !== 'zip') return mismatch('an OpenDocument text file (.odt)', head, 'OpenDocument file')
      const names = await listZipEntries(r)
      if (!names) return fail('The OpenDocument file is damaged or incomplete. Re-save it and upload it again.')
      if (names.length && !names.includes('content.xml'))
        return fail('This file isn\'t an OpenDocument text file. Upload the manuscript as .odt or .docx.')
      return ok
    }
    case 'rtf':
      return sniff(head) === 'rtf' ? ok : mismatch('a Rich Text file (.rtf)', head, 'RTF file')
    case 'pdf': {
      if (sniff(head) !== 'pdf') return mismatch('a PDF', head, 'PDF')
      const tailLen = Math.min(r.size, 65_536)
      const tail = (await r.read(r.size - tailLen, tailLen)).toString('latin1')
      if (!tail.includes('%%EOF')) return fail('The PDF is damaged or incomplete. Export it again and upload it again.')
      const headText = head.toString('latin1')
      if (tail.includes('/Encrypt') || headText.includes('/Encrypt'))
        return fail('This PDF is password-protected. Upload an unprotected copy so editors and reviewers can open it.')
      return ok
    }
    case 'zip': {
      if (sniff(head) !== 'zip') return mismatch('a ZIP archive', head, 'ZIP archive')
      const names = await listZipEntries(r)
      if (!names) return fail('The ZIP archive is damaged or incomplete. Create it again and upload it again.')
      const files = names.filter(n => !n.endsWith('/') && !n.startsWith('__MACOSX/'))
      if (names.length && !files.some(n => MANUSCRIPT_IN_ARCHIVE.test(n)))
        return fail('No manuscript found in the archive — it needs a .tex, .docx, .odt, .rtf, .md or .pdf file.')
      return ok
    }
    case '7z':
      return sniff(head) === '7z' ? ok : mismatch('a 7-Zip archive (.7z)', head, '7-Zip archive')
    case 'latex':
    case 'markdown': {
      const label = kind === 'latex' ? 'a LaTeX (.tex) file' : 'a text/Markdown file'
      if (sniff(head) || !isText(head)) return mismatch(label, head, kind === 'latex' ? '.tex file' : 'text file')
      if (!head.toString('utf8').trim() && r.size <= head.length) return fail('The file is empty.')
      return ok
    }
  }
}

// ── Artwork and supplementary files ────────────────────────────────────────
// Declared MIME → what the bytes must look like. `text` = any non-binary text.
const ASSET_SIGNATURE: Record<string, Kind | 'text' | 'svg' | 'zipdoc'> = {
  'image/jpeg': 'jpeg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp',
  'image/tiff': 'tiff', 'image/svg+xml': 'svg', 'image/x-eps': 'eps',
  'application/postscript': 'eps', 'application/pdf': 'pdf',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'zipdoc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'zipdoc',
  'application/vnd.oasis.opendocument.text': 'zipdoc',
  'application/vnd.oasis.opendocument.spreadsheet': 'zipdoc',
  'application/vnd.ms-excel': 'ole', 'application/msword': 'ole',
  'application/zip': 'zip', 'application/x-zip-compressed': 'zip',
  'text/csv': 'text', 'application/json': 'text', 'text/plain': 'text', 'text/markdown': 'text',
  'video/mp4': 'mp4', 'audio/mpeg': 'mp3',
}

export function isAcceptedAssetMime(mime: string): boolean {
  return mime in ASSET_SIGNATURE
}

export async function checkAsset(r: ByteReader, mime: string): Promise<Verdict> {
  if (r.size === 0) return fail('The file is empty.')
  const expected = ASSET_SIGNATURE[mime]
  if (!expected) return fail(`This file type (${mime || 'unknown'}) isn't accepted.`)
  const head = await r.read(0, Math.min(r.size, 4096))
  const kind = sniff(head)

  if (expected === 'text') {
    return !kind && isText(head) ? ok : fail(`This file should be plain text (${mime}), but its contents are ${kind ? KIND_DESC[kind] : 'binary data'}.`)
  }
  if (expected === 'svg') {
    return !kind && isText(head) && /<svg[\s>]/i.test(head.toString('utf8'))
      ? ok : fail('This file isn\'t a valid SVG image.')
  }
  if (expected === 'zipdoc') {
    if (kind !== 'zip') return fail(`This file isn't the type its name says${kind ? ` — its contents are ${KIND_DESC[kind]}` : ''}.`)
    return (await listZipEntries(r)) ? ok : fail('The file is damaged or incomplete. Re-save it and upload it again.')
  }
  if (kind !== expected) {
    return fail(kind
      ? `This file's name says ${KIND_DESC[expected]}, but its contents are ${KIND_DESC[kind]}.`
      : `This file isn't a valid ${KIND_DESC[expected].replace(/^an? /, '')}.`)
  }
  return ok
}
