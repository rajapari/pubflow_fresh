// Turning a manuscript into LaTeX source for the LaTeX service: the
// multilingual preamble, the Pandoc conversion and the services' error
// handling. Kept free of queues and database access so the language golden
// files (test/golden) run exactly this code without Redis or Postgres.
import { UnrecoverableError } from 'bullmq'

// Both services return a JSON body ({error, log?}) on failure; surface that
// instead of the raw, unparsed JSON string. A 4xx, or a compile failure that
// came back with a compiler log, will fail identically every time — those
// skip BullMQ's retries (3 attempts with backoff turned one bad manuscript
// into a two-minute wait). A crash or timeout with no log may be transient.
export async function serviceError(res: Response): Promise<Error> {
  const text = await res.text()
  let message = text
  let deterministic = res.status >= 400 && res.status < 500
  try {
    const body = JSON.parse(text) as { error?: string; log?: string }
    message = [body.error, body.log].filter(Boolean).join('\n\n') || text
    if (body.log) deterministic = true
  } catch {
    // Not JSON (a proxy/5xx page, etc.) — fall back to the raw text.
  }
  return deterministic ? new UnrecoverableError(message) : new Error(message)
}

// Added to every Word/ODT/Markdown → LaTeX conversion, compiled with
// LuaLaTeX. Pandoc's default font (Latin Modern) has no Tamil, Devanagari,
// Arabic, Chinese or Greek glyphs, and TeX silently drops characters it
// can't draw — so without this a multilingual paper "compiled" with those
// paragraphs simply missing. babel's onchar mode picks the script (font and
// text direction, for Arabic) from the characters themselves; the fallback
// chain covers maths symbols and emoji in running text. The fonts are
// installed in services/latex/Dockerfile.
//
// The first line keeps Pandoc's template from loading selnolig under
// LuaLaTeX (marks it as already loaded). selnolig only suppresses a few
// English ligatures, and it crashes the whole compile ("bad argument #1 to
// 'char'") on HarfBuzz-shaped Devanagari and Arabic text: found by the X6
// language golden files, where the Hindi, Arabic and Urdu articles produced
// no PDF at all.
export const MULTILINGUAL_PREAMBLE = String.raw`
\makeatletter\@namedef{ver@selnolig.sty}{}\makeatother
\directlua{luaotfload.add_fallback("pubflowfallback", {"DejaVuSerif:mode=harf;", "NotoColorEmoji:mode=harf;"})}
\setmainfont{Latin Modern Roman}[RawFeature={fallback=pubflowfallback}]
\usepackage[bidi=basic]{babel}
\babelprovide[import, main]{english}
\babelprovide[import, onchar=ids fonts]{tamil}
\babelprovide[import, onchar=ids fonts]{hindi}
\babelprovide[import, onchar=ids fonts]{arabic}
\babelprovide[import, onchar=ids fonts]{chinese}
\babelprovide[import, onchar=ids fonts]{greek}
\babelfont[tamil]{rm}[Renderer=HarfBuzz]{Noto Serif Tamil}
\babelfont[hindi]{rm}[Renderer=HarfBuzz]{Noto Serif Devanagari}
\babelfont[arabic]{rm}[Renderer=HarfBuzz]{Amiri}
\babelfont[chinese]{rm}{FandolSong-Regular.otf}
\babelfont[greek]{rm}{Noto Serif}
`.trim()

/** A journal's house body font (Publisher Setup › Typography) replaces
 *  Latin Modern as the main font; the fallback chain for other scripts
 *  stays. Files are compile resources in the working directory. */
export interface BodyFont { regular: string; bold?: string; italic?: string; boldItalic?: string }

export function preambleFor(bodyFont?: BodyFont | null): string {
  if (!bodyFont) return MULTILINGUAL_PREAMBLE
  const opts = [
    'Path=./',
    bodyFont.bold && `BoldFont=${bodyFont.bold}`,
    bodyFont.italic && `ItalicFont=${bodyFont.italic}`,
    bodyFont.boldItalic && `BoldItalicFont=${bodyFont.boldItalic}`,
    'RawFeature={fallback=pubflowfallback}',
  ].filter(Boolean).join(', ')
  const line = String.raw`\setmainfont{Latin Modern Roman}[RawFeature={fallback=pubflowfallback}]`
  // Function replacement: font names must never be read as `$` patterns.
  return MULTILINGUAL_PREAMBLE.replace(line, () => String.raw`\setmainfont{` + bodyFont.regular + `}[${opts}]`)
}


// Word/ODT/Markdown manuscripts aren't LaTeX — sending their raw bytes to
// the compiler is what produced "Missing \begin{document}". Convert them
// with Pandoc first; it also hands back the embedded images as separate
// files so the \includegraphics paths in its output resolve.
export async function convertToLatex(input: Buffer, inputFormat: string, documentClass: string, bodyFont?: BodyFont | null, resources: Record<string, string> = {}) {
  const res = await fetch(`${process.env.PANDOC_SERVICE_URL ?? 'http://localhost:4000'}/convert`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      inputFormat,
      outputFormat: 'latex',
      content: input.toString('base64'),
      // A master's images are already files of their own (resources).
      extractMedia: !['jats', 'bits'].includes(inputFormat),
      ...(Object.keys(resources).length ? { resources } : {}),
      variables: { documentclass: documentClass, 'header-includes': preambleFor(bodyFont) },
    }),
  })
  if (!res.ok) {
    const err = await serviceError(res)
    const message = `Converting the ${inputFormat.toUpperCase()} manuscript to LaTeX failed: ${err.message}`
    throw err instanceof UnrecoverableError ? new UnrecoverableError(message) : new Error(message)
  }
  const out = await res.json() as { content: string; media?: Record<string, string> }
  const source = Buffer.from(out.content, 'base64').toString('utf-8')
  // A blank manuscript (e.g. an untouched "Create in Editor" document)
  // converts to an empty body, and LaTeX then produces no PDF at all.
  // Say so plainly instead of reporting a compiler failure.
  const body = source.split('\\begin{document}')[1]?.split('\\end{document}')[0] ?? ''
  if (!body.trim())
    throw new UnrecoverableError('The manuscript is empty — there is no text to typeset. Upload or write the full manuscript, then try again.')
  return { source, media: out.media ?? {} }
}
