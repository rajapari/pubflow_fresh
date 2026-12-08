// Upload content checks: files are judged by their bytes, not their names.
// Synthetic buffers only — the real sample files (test-data/) aren't in git.
import { describe, it, expect } from 'vitest'
import { bufferReader, checkManuscript, checkAsset, listZipEntries, sniff } from '../src/lib/file-inspect.js'

// Minimal stored (uncompressed) ZIP — enough structure for the directory
// reader; CRCs are left zero since nothing here verifies them.
function zip(names: string[]): Buffer {
  const locals: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0
  for (const name of names) {
    const n = Buffer.from(name, 'utf8')
    const body = Buffer.from('x')
    const lh = Buffer.alloc(30)
    lh.writeUInt32LE(0x04034b50, 0)
    lh.writeUInt32LE(body.length, 18); lh.writeUInt32LE(body.length, 22)
    lh.writeUInt16LE(n.length, 26)
    const ch = Buffer.alloc(46)
    ch.writeUInt32LE(0x02014b50, 0)
    ch.writeUInt32LE(body.length, 20); ch.writeUInt32LE(body.length, 24)
    ch.writeUInt16LE(n.length, 28)
    ch.writeUInt32LE(offset, 42)
    locals.push(lh, n, body)
    central.push(ch, n)
    offset += lh.length + n.length + body.length
  }
  const cd = Buffer.concat(central)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(names.length, 8); eocd.writeUInt16LE(names.length, 10)
  eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, cd, eocd])
}

const JPEG = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex')
const PNG  = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(16)])
const PDF  = Buffer.from('%PDF-1.7\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n', 'latin1')
const DOCX = zip(['[Content_Types].xml', 'word/document.xml'])
const r = bufferReader

describe('sniff', () => {
  it('identifies common formats by magic bytes', () => {
    expect(sniff(JPEG)).toBe('jpeg')
    expect(sniff(PNG)).toBe('png')
    expect(sniff(PDF)).toBe('pdf')
    expect(sniff(DOCX)).toBe('zip')
    expect(sniff(Buffer.from('hello'))).toBeNull()
  })
})

describe('listZipEntries', () => {
  it('lists a whole archive and returns null for a truncated one', async () => {
    expect(await listZipEntries(r(DOCX))).toEqual(['[Content_Types].xml', 'word/document.xml'])
    expect(await listZipEntries(r(DOCX.subarray(0, DOCX.length - 30)))).toBeNull()
  })
})

describe('checkManuscript', () => {
  it('accepts a real .docx', async () => {
    expect(await checkManuscript(r(DOCX), 'docx')).toEqual({ ok: true })
  })

  it('rejects an empty file with a message', async () => {
    expect(await checkManuscript(r(Buffer.alloc(0)), 'docx')).toEqual({ ok: false, message: 'The file is empty.' })
  })

  it('names what a disguised file really is (JPEG renamed to .docx)', async () => {
    const v = await checkManuscript(r(JPEG), 'docx')
    expect(v.ok).toBe(false)
    expect(!v.ok && v.message).toMatch(/should be a Word document.*JPEG image/)
  })

  it('rejects a truncated .docx', async () => {
    const v = await checkManuscript(r(DOCX.subarray(0, DOCX.length - 30)), 'docx')
    expect(!v.ok && v.message).toMatch(/damaged or incomplete/)
  })

  it('rejects macro-enabled documents and other Office files posing as .docx', async () => {
    const macro = await checkManuscript(r(zip(['word/document.xml', 'word/vbaProject.bin'])), 'docx')
    expect(!macro.ok && macro.message).toMatch(/Macro-enabled/)
    const xlsx = await checkManuscript(r(zip(['xl/workbook.xml'])), 'docx')
    expect(!xlsx.ok && xlsx.message).toMatch(/Excel spreadsheet/)
  })

  it('checks PDFs for completeness and encryption', async () => {
    expect(await checkManuscript(r(PDF), 'pdf')).toEqual({ ok: true })
    const cut = await checkManuscript(r(PDF.subarray(0, 20)), 'pdf')
    expect(!cut.ok && cut.message).toMatch(/damaged or incomplete/)
    const locked = await checkManuscript(r(Buffer.from('%PDF-1.7\ntrailer<</Encrypt 5 0 R>>\n%%EOF', 'latin1')), 'pdf')
    expect(!locked.ok && locked.message).toMatch(/password-protected/)
  })

  it('requires a manuscript inside a ZIP', async () => {
    expect(await checkManuscript(r(zip(['paper/main.tex', 'paper/fig1.png'])), 'zip')).toEqual({ ok: true })
    const v = await checkManuscript(r(zip(['fig1.png', '__MACOSX/main.tex'])), 'zip')
    expect(!v.ok && v.message).toMatch(/No manuscript found/)
  })

  it('rejects binary content posing as LaTeX', async () => {
    expect(await checkManuscript(r(Buffer.from('\\documentclass{article}')), 'latex')).toEqual({ ok: true })
    expect((await checkManuscript(r(PNG), 'latex')).ok).toBe(false)
  })
})

describe('checkAsset', () => {
  it('accepts matching images, PDFs and spreadsheets', async () => {
    expect(await checkAsset(r(JPEG), 'image/jpeg')).toEqual({ ok: true })
    expect(await checkAsset(r(PDF), 'application/pdf')).toEqual({ ok: true })
    expect(await checkAsset(r(zip(['xl/workbook.xml'])), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')).toEqual({ ok: true })
    expect(await checkAsset(r(Buffer.from('a,b\n1,2\n')), 'text/csv')).toEqual({ ok: true })
  })

  it('rejects empty files and mismatched contents with a message', async () => {
    expect(await checkAsset(r(Buffer.alloc(0)), 'image/jpeg')).toEqual({ ok: false, message: 'The file is empty.' })
    const v = await checkAsset(r(Buffer.from('not an image at all')), 'image/png')
    expect(!v.ok && v.message).toMatch(/isn't a valid PNG image/)
    const w = await checkAsset(r(JPEG), 'image/png')
    expect(!w.ok && w.message).toMatch(/contents are a JPEG image/)
  })
})
