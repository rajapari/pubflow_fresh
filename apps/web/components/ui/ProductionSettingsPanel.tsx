'use client'

// Production settings for a publisher (applies to all its journals) or a
// journal (overrides its publisher section by section). The bots read the
// effective settings when they run: image checks (colour, dpi, formats),
// PDF preflight, JATS/EPUB validation, licence & copyright in the XML/EPUB
// and on the submission form, and body fonts for LaTeX typesetting.
import React, { useState } from 'react'
import { toast } from 'sonner'
import {
  ARTWORK_FORMATS, ICC_PROFILES, LICENSE_INFO, LICENSE_TYPES, PRODUCTION_SECTIONS, PRODUCTION_SECTION_LABELS,
  ProductionSectionSchemas, type ProductionSection, type ProductionSettings,
} from '@pubflow/types'
import { trpc } from '@/lib/trpc-client'
import { Button } from '@/components/ui/Form'
import { useConfirm } from '@/components/ui/ConfirmDialog'

type Scope = { publisherId: string } | { publicationId: string }
type FileOpt = { id: string; name: string; filename: string }
type Draft = Record<string, unknown>

const SECTION_HELP: Record<ProductionSection, string> = {
  colour:     'Whether print artwork must be CMYK, and the printer’s colour profile PDFs are checked against.',
  artwork:    'Minimum resolution and file formats the artwork bot checks every figure against.',
  page:       'Trim size and bleed of the printed page, used by PDF preflight.',
  preflight:  'What the PDF preflight checks on typeset PDFs before they can go to print.',
  validation: 'Which JATS tag set the XML is written in, and how strict the XML/EPUB checks are before publishing.',
  licence:    'The licences authors can choose, the default one, and who holds copyright. Written into the JATS XML and EPUB.',
  typography: 'Body text fonts used when articles are typeset with LaTeX from Word/Markdown. Upload fonts under Files first.',
}

const JATS_LABEL = {
  archiving: 'Archiving and Interchange (green) — most permissive, PMC deposit',
  publishing: 'Journal Publishing (blue) — for publishers’ own XML',
  articleauthoring: 'Article Authoring (orange) — strictest',
} as const
const PDFX_LABEL = { NONE: 'No PDF/X standard', PDF_X_1A: 'PDF/X-1a (CMYK only, no transparency)', PDF_X_3: 'PDF/X-3', PDF_X_4: 'PDF/X-4 (recommended for modern workflows)' } as const
const HOLDER_LABEL = { AUTHORS: 'The authors', PUBLISHER: 'The publisher', CUSTOM: 'Someone else' } as const
const iccLabel = (k: string) => ICC_PROFILES.find(p => p.key === k)?.label ?? k

const inputCls = 'mt-1 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm font-normal focus:outline-none focus:ring-2 focus:ring-brand-500'

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <label className="block text-xs font-medium text-gray-700">
      {label}
      {children}
      {hint && <span className="mt-1 block font-normal text-gray-500">{hint}</span>}
    </label>
  )
}

function Check({ checked, onChange, label, hint }: { checked: boolean; onChange: (v: boolean) => void; label: string; hint?: string }) {
  return (
    <label className="flex items-start gap-2 text-sm text-gray-700">
      <input type="checkbox" checked={checked} onChange={e => onChange(e.target.checked)}
        className="mt-0.5 h-4 w-4 rounded border-gray-300 text-brand-600 focus:ring-brand-500" />
      <span>{label}{hint && <span className="block text-xs text-gray-500">{hint}</span>}</span>
    </label>
  )
}

function NumberField({ label, value, onChange, min, max, step = 1, hint }: {
  label: string; value: number; onChange: (v: number) => void; min: number; max: number; step?: number; hint?: string
}) {
  return (
    <Field label={label} hint={hint}>
      <input type="number" min={min} max={max} step={step} value={Number.isFinite(value) ? value : ''}
        onChange={e => onChange(e.target.value === '' ? NaN : Number(e.target.value))} className={inputCls} />
    </Field>
  )
}

function summary(section: ProductionSection, s: ProductionSettings, files: Map<string, string>): string[] {
  switch (section) {
    case 'colour': {
      const c = s.colour
      return [
        c.printColour === 'CMYK_REQUIRED' ? 'Print artwork must be CMYK (or greyscale)' : 'RGB artwork accepted (converted at output)',
        `Colour profile: ${c.iccProfile === 'CUSTOM' ? (files.get(c.customIccFileId ?? '') ?? 'custom ICC file') : iccLabel(c.iccProfile)}`,
      ]
    }
    case 'artwork': {
      const a = s.artwork
      return [`Photos at least ${a.photoMinDpi} dpi · line art at least ${a.lineArtMinDpi} dpi`, `Formats: ${a.acceptedFormats.join(', ')}`]
    }
    case 'page': {
      const p = s.page
      return [`Trim ${p.trimWidthMm} × ${p.trimHeightMm} mm · bleed ${p.bleedMm} mm`]
    }
    case 'preflight': {
      const p = s.preflight
      const checks = [p.checkTrimSize && 'trim size', p.requireBleed && 'bleed', p.minImageDpi > 0 && `images ≥ ${p.minImageDpi} dpi`].filter(Boolean)
      return [
        PDFX_LABEL[p.pdfxStandard],
        `Output intent ${p.outputIntent === 'REQUIRED' ? 'required' : 'recommended (warning only)'}`,
        checks.length ? `Also checks ${checks.join(', ')}` : 'No page size, bleed or image resolution checks',
      ]
    }
    case 'validation': {
      const v = s.validation
      const extra = [v.requireLicenseInXml && 'licence in XML required', v.requireEpubAccessibility && 'EPUB accessibility metadata required', v.warningsBlockPublishing && 'warnings block publishing'].filter(Boolean)
      return [`JATS: ${JATS_LABEL[v.jatsFlavour].split(' — ')[0]}`, extra.length ? extra.join(' · ') : 'Only errors block publishing']
    }
    case 'licence': {
      const l = s.licence
      return [
        `Offered: ${l.allowed.map(x => LICENSE_INFO[x].label).join(', ')}`,
        `Default: ${l.defaultLicence ? LICENSE_INFO[l.defaultLicence].label : 'none (author chooses)'}`,
        `Copyright: ${l.copyrightHolder === 'CUSTOM' ? l.customHolder : HOLDER_LABEL[l.copyrightHolder]}`,
      ]
    }
    case 'typography': {
      const t = s.typography
      if (!t.bodyRegular) return ['Engine default fonts (Latin Modern)']
      const name = (id: string | null) => (id ? files.get(id) ?? 'uploaded font' : '—')
      return [`Body: ${name(t.bodyRegular)}`, `Bold: ${name(t.bodyBold)} · Italic: ${name(t.bodyItalic)} · Bold italic: ${name(t.bodyBoldItalic)}`]
    }
  }
}

function SectionForm({ section, draft, set, fonts, iccFiles }: {
  section: ProductionSection; draft: Draft; set: (patch: Draft) => void; fonts: FileOpt[]; iccFiles: FileOpt[]
}) {
  const d = draft as any // shape is checked by the section schema on save
  switch (section) {
    case 'colour':
      return (
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Print colour">
            <select value={d.printColour} onChange={e => set({ printColour: e.target.value })} className={inputCls}>
              <option value="RGB_ACCEPTED">RGB accepted — typesetter converts at output</option>
              <option value="CMYK_REQUIRED">CMYK required — RGB figures are sent back</option>
            </select>
          </Field>
          <Field label="Output colour profile" hint="PDFs are checked for this OutputIntent (a mismatch is a warning).">
            <select value={d.iccProfile} onChange={e => set({ iccProfile: e.target.value })} className={inputCls}>
              {ICC_PROFILES.map(p => <option key={p.key} value={p.key}>{p.label}</option>)}
            </select>
          </Field>
          {d.iccProfile === 'CUSTOM' && (
            <Field label="Uploaded ICC profile" hint={iccFiles.length ? undefined : 'Upload one under Files › ICC colour profiles first.'}>
              <select value={d.customIccFileId ?? ''} onChange={e => set({ customIccFileId: e.target.value || null })} className={inputCls}>
                <option value="">Choose…</option>
                {iccFiles.map(f => <option key={f.id} value={f.id}>{f.name}</option>)}
              </select>
            </Field>
          )}
        </div>
      )
    case 'artwork':
      return (
        <div className="space-y-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <NumberField label="Photos / colour & greyscale images (min dpi)" value={d.photoMinDpi} min={72} max={2400} onChange={v => set({ photoMinDpi: v })} hint="Usually 300." />
            <NumberField label="Line art / black & white bitmaps (min dpi)" value={d.lineArtMinDpi} min={72} max={2400} onChange={v => set({ lineArtMinDpi: v })} hint="Usually 600–1200." />
          </div>
          <fieldset className="text-xs font-medium text-gray-700">
            Accepted file formats
            <div className="mt-2 flex flex-wrap gap-4 font-normal">
              {ARTWORK_FORMATS.map(f => (
                <Check key={f} label={f} checked={d.acceptedFormats.includes(f)}
                  onChange={on => set({ acceptedFormats: on ? [...d.acceptedFormats, f] : d.acceptedFormats.filter((x: string) => x !== f) })} />
              ))}
            </div>
          </fieldset>
        </div>
      )
    case 'page':
      return (
        <div className="space-y-2">
          <div className="grid gap-3 sm:grid-cols-3">
            <NumberField label="Trim width (mm)" value={d.trimWidthMm} min={50} max={1000} step={0.1} onChange={v => set({ trimWidthMm: v })} />
            <NumberField label="Trim height (mm)" value={d.trimHeightMm} min={50} max={1000} step={0.1} onChange={v => set({ trimHeightMm: v })} />
            <NumberField label="Bleed (mm)" value={d.bleedMm} min={0} max={20} step={0.5} onChange={v => set({ bleedMm: v })} />
          </div>
          <div className="flex flex-wrap gap-2 text-xs">
            {[['A4', 210, 297], ['Letter', 215.9, 279.4], ['B5', 176, 250], ['Royal octavo', 156, 234], ['Demy', 138, 216]].map(([n, w, h]) => (
              <button key={n as string} type="button" onClick={() => set({ trimWidthMm: w, trimHeightMm: h })}
                className="rounded-full border border-gray-300 px-2.5 py-0.5 text-gray-600 hover:bg-gray-50">{n} ({w}×{h})</button>
            ))}
          </div>
        </div>
      )
    case 'preflight':
      return (
        <div className="space-y-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="PDF/X standard" hint="The PDF must declare this version. PDF/X-1a also fails RGB images.">
              <select value={d.pdfxStandard} onChange={e => set({ pdfxStandard: e.target.value })} className={inputCls}>
                {Object.entries(PDFX_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
              </select>
            </Field>
            <Field label="Output intent (colour profile in the PDF)">
              <select value={d.outputIntent} onChange={e => set({ outputIntent: e.target.value })} className={inputCls}>
                <option value="RECOMMENDED">Recommended — missing is a warning</option>
                <option value="REQUIRED">Required — missing fails preflight</option>
              </select>
            </Field>
            <NumberField label="Minimum image resolution in the PDF (dpi)" value={d.minImageDpi} min={0} max={2400}
              onChange={v => set({ minImageDpi: v })} hint="Effective resolution at placed size. 0 = don’t check." />
          </div>
          <Check label="Check the page size matches the trim size" hint="Uses Page size & bleed." checked={d.checkTrimSize} onChange={v => set({ checkTrimSize: v })} />
          <Check label="Require bleed" hint="The PDF’s bleed box must extend past the trim by the bleed set under Page size & bleed." checked={d.requireBleed} onChange={v => set({ requireBleed: v })} />
        </div>
      )
    case 'validation':
      return (
        <div className="space-y-3">
          <Field label="JATS tag set" hint="Written by the XML conversion and checked by the validator.">
            <select value={d.jatsFlavour} onChange={e => set({ jatsFlavour: e.target.value })} className={inputCls}>
              {Object.entries(JATS_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
          </Field>
          <Check label="Require a licence in the JATS XML" hint="<permissions><license> must be present (filled from Licence & copyright)." checked={d.requireLicenseInXml} onChange={v => set({ requireLicenseInXml: v })} />
          <Check label="Require EPUB accessibility metadata" hint="schema.org accessMode, accessibilityFeature, hazard and summary in the EPUB package." checked={d.requireEpubAccessibility} onChange={v => set({ requireEpubAccessibility: v })} />
          <Check label="Warnings block publishing too" hint="Off: only errors block publishing." checked={d.warningsBlockPublishing} onChange={v => set({ warningsBlockPublishing: v })} />
        </div>
      )
    case 'licence':
      return (
        <div className="space-y-3">
          <fieldset className="text-xs font-medium text-gray-700">
            Licences authors can choose
            <div className="mt-2 grid gap-1.5 font-normal sm:grid-cols-2">
              {LICENSE_TYPES.map(l => (
                <Check key={l} label={LICENSE_INFO[l].label} checked={d.allowed.includes(l)}
                  onChange={on => {
                    const allowed = on ? [...d.allowed, l] : d.allowed.filter((x: string) => x !== l)
                    set({ allowed, defaultLicence: allowed.includes(d.defaultLicence) ? d.defaultLicence : null })
                  }} />
              ))}
            </div>
          </fieldset>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Default licence">
              <select value={d.defaultLicence ?? ''} onChange={e => set({ defaultLicence: e.target.value || null })} className={inputCls}>
                <option value="">None — the author chooses</option>
                {d.allowed.map((l: keyof typeof LICENSE_INFO) => <option key={l} value={l}>{LICENSE_INFO[l].label}</option>)}
              </select>
            </Field>
            <Field label="Copyright holder">
              <select value={d.copyrightHolder} onChange={e => set({ copyrightHolder: e.target.value })} className={inputCls}>
                {Object.entries(HOLDER_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
              </select>
            </Field>
            {d.copyrightHolder === 'CUSTOM' && (
              <Field label="Copyright holder name">
                <input value={d.customHolder} maxLength={200} onChange={e => set({ customHolder: e.target.value })} className={inputCls}
                  placeholder="e.g. The Society for Applied Things" />
              </Field>
            )}
          </div>
        </div>
      )
    case 'typography': {
      const pick = (key: string, label: string) => (
        <Field label={label}>
          <select value={d[key] ?? ''} onChange={e => set({ [key]: e.target.value || null })} className={inputCls}>
            <option value="">{key === 'bodyRegular' ? 'Engine default (Latin Modern)' : 'Not set'}</option>
            {fonts.map(f => <option key={f.id} value={f.id}>{f.name} ({f.filename})</option>)}
          </select>
        </Field>
      )
      return (
        <div className="space-y-2">
          {fonts.length === 0 && <p className="text-xs text-amber-700">No fonts uploaded yet — add them under Files › Fonts.</p>}
          <div className="grid gap-3 sm:grid-cols-2">
            {pick('bodyRegular', 'Regular')}
            {pick('bodyBold', 'Bold')}
            {pick('bodyItalic', 'Italic')}
            {pick('bodyBoldItalic', 'Bold italic')}
          </div>
        </div>
      )
    }
  }
}

export function ProductionSettingsPanel({ scope, canEdit }: { scope: Scope; canEdit: boolean }) {
  const isJournal = 'publicationId' in scope
  const settingsQ = trpc.publisher.settings.useQuery(scope)
  const fontsQ = trpc.setupFile.list.useQuery({ ...scope, kind: 'FONT', inherited: true })
  const iccQ = trpc.setupFile.list.useQuery({ ...scope, kind: 'ICC_PROFILE', inherited: true })
  const updateM = trpc.publisher.updateSection.useMutation()
  const resetM = trpc.publisher.resetSection.useMutation()
  const { confirm, ConfirmDialog } = useConfirm()
  const [editing, setEditing] = useState<{ section: ProductionSection; draft: Draft } | null>(null)

  const fonts = (fontsQ.data ?? []) as FileOpt[]
  const iccFiles = (iccQ.data ?? []) as FileOpt[]
  const fileNames = new Map([...fonts, ...iccFiles].map(f => [f.id, f.name]))

  if (settingsQ.isLoading) return <p className="p-5 text-sm text-gray-400">Loading…</p>
  if (!settingsQ.data) return <p className="p-5 text-sm text-red-600">{settingsQ.error?.message ?? 'Could not load the settings'}</p>
  const { effective, source, publisher } = settingsQ.data
  const effectiveSettings = effective as ProductionSettings

  const sourceBadge = (s: string) => {
    if (s === 'journal') return <span className="rounded-full bg-brand-50 px-2 py-0.5 text-xs font-medium text-brand-700">Customised for this journal</span>
    if (s === 'publisher') return isJournal
      ? <span className="rounded-full bg-gray-100 px-2 py-0.5 text-xs text-gray-600">From {publisher?.name ?? 'publisher'}</span>
      : <span className="rounded-full bg-brand-50 px-2 py-0.5 text-xs font-medium text-brand-700">Set for this publisher</span>
    return <span className="rounded-full bg-gray-100 px-2 py-0.5 text-xs text-gray-500">Built-in default</span>
  }

  const save = async () => {
    if (!editing) return
    const parsed = ProductionSectionSchemas[editing.section].safeParse(editing.draft)
    if (!parsed.success) {
      const i = parsed.error.issues[0]
      toast.error(i ? `${i.path.join(' ') || 'Value'}: ${i.message}` : 'Check the values')
      return
    }
    try {
      await updateM.mutateAsync({ ...scope, section: editing.section, values: parsed.data })
      toast.success(`${PRODUCTION_SECTION_LABELS[editing.section]} saved`)
      setEditing(null)
      settingsQ.refetch()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not save')
    }
  }

  const reset = async (section: ProductionSection) => {
    const label = PRODUCTION_SECTION_LABELS[section]
    if (!(await confirm({
      title: isJournal ? `Use the publisher’s ${label}?` : `Reset ${label}?`,
      message: isJournal
        ? `This journal’s own ${label} settings are removed and it follows ${publisher?.name ?? 'the publisher'} (or the built-in defaults) again.`
        : `This publisher’s ${label} settings are removed and its journals fall back to the built-in defaults, unless a journal has its own.`,
      confirmLabel: isJournal ? 'Use publisher settings' : 'Reset',
    }))) return
    try {
      await resetM.mutateAsync({ ...scope, section })
      toast.success('Done')
      settingsQ.refetch()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not reset')
    }
  }

  const ownSource = isJournal ? 'journal' : 'publisher'

  return (
    <div className="divide-y divide-gray-100">
      {ConfirmDialog}
      {isJournal && (
        <p className="px-5 py-3 text-xs text-gray-500">
          {publisher
            ? <>This journal follows <strong>{publisher.name}</strong>’s settings unless you customise a section here.</>
            : <>This journal isn’t attached to a publisher, so it uses the built-in defaults unless you customise a section.</>}
        </p>
      )}
      {PRODUCTION_SECTIONS.map(section => {
        const isEditing = editing?.section === section
        const own = source[section] === ownSource
        return (
          <div key={section} className="p-5 space-y-2">
            <div className="flex items-start justify-between gap-4">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="text-sm font-semibold text-gray-900">{PRODUCTION_SECTION_LABELS[section]}</h3>
                  {sourceBadge(source[section])}
                </div>
                <p className="mt-0.5 text-xs text-gray-500">{SECTION_HELP[section]}</p>
              </div>
              {canEdit && !isEditing && (
                <div className="flex shrink-0 gap-3 text-xs">
                  <button
                    onClick={() => setEditing({ section, draft: structuredClone(effectiveSettings[section]) as Draft })}
                    className="font-medium text-brand-600 hover:underline"
                  >{own ? 'Edit' : isJournal ? 'Customise' : 'Set up'}</button>
                  {own && (
                    <button onClick={() => reset(section)} className="text-gray-600 hover:underline">
                      {isJournal ? 'Use publisher settings' : 'Reset to default'}
                    </button>
                  )}
                </div>
              )}
            </div>

            {isEditing ? (
              <div className="space-y-3 rounded-lg border border-brand-200 bg-brand-50/40 p-4">
                <SectionForm section={section} draft={editing.draft} fonts={fonts} iccFiles={iccFiles}
                  set={patch => setEditing(e => e && { ...e, draft: { ...e.draft, ...patch } })} />
                <div className="flex gap-2">
                  <Button onClick={save} loading={updateM.isPending}>Save</Button>
                  <Button variant="secondary" onClick={() => setEditing(null)}>Cancel</Button>
                </div>
              </div>
            ) : (
              <ul className="space-y-0.5 text-sm text-gray-700">
                {summary(section, effectiveSettings, fileNames).map(line => <li key={line}>{line}</li>)}
              </ul>
            )}
          </div>
        )
      })}
    </div>
  )
}
