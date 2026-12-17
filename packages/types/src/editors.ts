// The workspace shell's editor plugins (W1): which editor opens which kind
// of file, by its format. Rule 1 of section W: one shell, many editors,
// registered like tools. The full editors come with their own items (W3 to
// W16); until then a file opens in the best editor PubFlow has, which says
// how far it goes in the browser (`inBrowser`) and which item brings the
// rest (`fullEditor`). Someone allowed more than the editor does in the
// browser does the rest by uploading a new version (the file service, W2).
//
// The level a person gets is the permission matrix's (permissions.ts); an
// editor never gives more than that, only possibly less.
import { ACCESS_LEVELS, type Access, type FileKind } from './permissions.js'

export const EDITOR_IDS = [
  'onlyoffice', // Word, ODT, RTF, Markdown and PDF manuscripts (ONLYOFFICE)
  'file',       // any file PubFlow can't open in the browser yet: download, new version
  'master',     // the JATS or BITS master: versions, validation, edited copy, restore
  'images',     // figures and tables
  'proof',      // the Proof Workbench: marks become structured corrections
  'template',   // the journal's or series' page templates
  'epub',       // the ebook
  'cover',      // the cover image
  'metadata',   // the work's details
  'none',       // no editor yet (the index, W13)
] as const
export type EditorId = typeof EDITOR_IDS[number]

export type EditorPlugin = {
  id: EditorId
  label: string
  kinds: readonly FileKind[]
  /** Formats it opens (manuscript formats, upper case); any when absent. */
  formats?: readonly string[]
  /** The most it lets a person do in the browser. */
  inBrowser: Access
  /** The roadmap item that brings the full editor for these files. */
  fullEditor?: string
}

/** In order: the first plugin that takes the kind and format opens it. */
export const EDITOR_PLUGINS: readonly EditorPlugin[] = [
  { id: 'onlyoffice', label: 'Online document editor', kinds: ['manuscript'], formats: ['DOCX', 'ODT', 'RTF', 'MARKDOWN', 'PDF'], inBrowser: 'edit', fullEditor: 'W3' },
  // LaTeX sources and ZIP bundles: the LaTeX editor is W6.
  { id: 'file', label: 'Manuscript file', kinds: ['manuscript'], inBrowser: 'read', fullEditor: 'W6' },
  { id: 'master', label: 'Content master', kinds: ['master'], inBrowser: 'read', fullEditor: 'W4' },
  { id: 'images', label: 'Figures', kinds: ['artwork'], inBrowser: 'read', fullEditor: 'W7' },
  { id: 'proof', label: 'Proof Workbench', kinds: ['proof'], inBrowser: 'comment', fullEditor: 'W10' },
  { id: 'template', label: 'Page templates', kinds: ['template'], inBrowser: 'read', fullEditor: 'W11' },
  { id: 'epub', label: 'Ebook', kinds: ['epub'], inBrowser: 'read', fullEditor: 'W12' },
  { id: 'cover', label: 'Cover', kinds: ['cover'], inBrowser: 'read', fullEditor: 'W14' },
  { id: 'metadata', label: 'Details', kinds: ['metadata'], inBrowser: 'read', fullEditor: 'W15' },
  { id: 'none', label: 'Index', kinds: ['index'], inBrowser: 'none', fullEditor: 'W13' },
]

/** The plugin that opens this kind of file in this format. */
export function editorFor(kind: FileKind, format?: string | null): EditorPlugin {
  const f = format?.toUpperCase()
  const hit = EDITOR_PLUGINS.find(p => p.kinds.includes(kind) && (!p.formats || (f !== undefined && p.formats.includes(f))))
  // Every kind has a plugin without a format list, so this always finds one.
  return hit ?? EDITOR_PLUGINS.find(p => p.id === 'file')!
}

/** What the person can do in this editor now: their level, at most what
 *  the editor does in the browser. */
export function browserLevel(access: Access, plugin: EditorPlugin): Access {
  const r = (a: Access) => ACCESS_LEVELS.indexOf(a)
  return r(access) > r(plugin.inBrowser) ? plugin.inBrowser : access
}
