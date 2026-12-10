// Reads a manuscript's text, paragraph by paragraph, for the bots that need
// to understand its structure (metadata, references). Word files are read
// directly; ODT, LaTeX and Markdown are turned into Word first by Pandoc.
import { downloadFromMinio } from './storage.js'
import { collectTextNodes, getDocumentXml } from './docx.js'

export interface Paragraph { text: string; style: string }

/** The file's format has no text these bots can read. `message` is for people. */
export class UnreadableManuscript extends Error {}

const PANDOC_INPUT: Record<string, string> = { ODT: 'odt', LATEX: 'latex', MARKDOWN: 'markdown' }

export function docxParagraphs(docx: Buffer): Paragraph[] {
  const out: Paragraph[] = []
  const pRe = /<w:p(?:\s[^>]*)?>([\s\S]*?)<\/w:p>/g
  let m: RegExpExecArray | null
  const xml = getDocumentXml(docx)
  while ((m = pRe.exec(xml)) !== null) {
    const text = collectTextNodes(m[1]!).map(n => n.text).join('').replace(/\s+/g, ' ').trim()
    if (text) out.push({ text, style: m[1]!.match(/<w:pStyle\s+w:val="([^"]+)"/)?.[1] ?? '' })
  }
  return out
}

export async function manuscriptParagraphs(ms: { minioKey: string; format: string }): Promise<Paragraph[]> {
  const pandocInput = PANDOC_INPUT[ms.format]
  if (ms.format !== 'DOCX' && !pandocInput)
    throw new UnreadableManuscript(`${ms.format} manuscripts can't be read automatically`)

  const file = await downloadFromMinio(ms.minioKey)
  if (!pandocInput) {
    // Old binary .doc files are stored as DOCX too, but aren't ZIP packages.
    if (file.length < 4 || file.readUInt32LE(0) !== 0x04034b50)
      throw new UnreadableManuscript("Old Word (.doc) manuscripts can't be read automatically")
    return docxParagraphs(file)
  }

  const res = await fetch(`${process.env.PANDOC_SERVICE_URL ?? 'http://localhost:4000'}/convert`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ inputFormat: pandocInput, outputFormat: 'docx', content: file.toString('base64') }),
    signal: AbortSignal.timeout(120_000),
  })
  if (!res.ok) throw new Error(`Reading the manuscript failed: ${(await res.text()).slice(0, 300)}`)
  const { content } = await res.json() as { content: string }
  return docxParagraphs(Buffer.from(content, 'base64'))
}
