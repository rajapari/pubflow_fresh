'use client'

import React, { useState, useEffect } from 'react'
import { useParams, useRouter } from 'next/navigation'
import { ArrowLeft, CheckCircle, ChevronDown, ChevronUp, Upload, PenLine } from 'lucide-react'
import { toast } from 'sonner'
import Link from 'next/link'
import { AuthorKitList, licenceOptions, useAuthorInfo } from '@/components/ui/AuthorJournalInfo'
import { trpc } from '@/lib/trpc-client'
import { ExtractedDetails } from '@/components/ui/ExtractedDetails'
import { FileUpload } from '@/components/ui/FileUpload'
import { AssetUpload } from '@/components/ui/AssetUpload'
import { Button, Select, TextArea } from '@/components/ui/Form'
import { useConfirm } from '@/components/ui/ConfirmDialog'
import { movesFrom, starterDocument, workflowFor, type StarterDocument } from '@pubflow/types'

const STARTER_WORDS: Record<StarterDocument, string> = {
  'blank': 'manuscript', 'proposal': 'book proposal', 'fiction-proposal': 'submission (pitch, synopsis, opening chapters)',
  'volume-proposal': 'proposal for the collection', 'book': 'book', 'chapter': 'chapter', 'entry': 'entry', 'front-matter': 'introduction and front matter',
}

type AssetType = 'FIGURE' | 'TABLE' | 'SUPPLEMENTARY' | 'COVER'
type ManuscriptMode = 'upload' | 'editor'

const ASSET_TYPES: { type: AssetType; label: string; description: string }[] = [
  { type: 'FIGURE',        label: 'Figure',        description: 'Charts, graphs, photographs, diagrams' },
  { type: 'TABLE',         label: 'Table',         description: 'Data tables as image or PDF' },
  { type: 'SUPPLEMENTARY', label: 'Supplementary', description: 'Additional files, datasets, appendices' },
  { type: 'COVER',         label: 'Cover Art',     description: 'Journal cover image or book cover' },
]

export default function UploadManuscriptPage() {
  const params = useParams()
  const router = useRouter()
  const submissionId = params.id as string

  const [mode,              setMode]              = useState<ManuscriptMode>('upload')
  const [manuscriptReady,   setManuscriptReady]   = useState(false)
  const [artworkOpen,       setArtworkOpen]       = useState(false)
  const [selectedAssetType, setSelectedAssetType] = useState<AssetType>('FIGURE')
  const [assetCount,        setAssetCount]        = useState(0)
  // Artwork chosen but not yet uploaded is not part of the submission.
  const [stagedArtwork,     setStagedArtwork]     = useState<string | null>(null)
  const [artworkUploading,  setArtworkUploading]  = useState(false)
  const [disclosuresOpen,   setDisclosuresOpen]   = useState(false)
  const [compliance, setCompliance] = useState({
    licenseType: '',
    agreeToCopyright: false,
    ethicsStatement: '',
    trialRegistrationNumber: '',
    fundingStatement: '',
    coiStatement: '',
    dataAvailabilityStatement: '',
  })
  const [complianceTouched, setComplianceTouched] = useState(false)

  const submissionQ        = trpc.submission.byId.useQuery({ id: submissionId })
  const submitM            = trpc.submission.submit.useMutation()
  const createBlankM       = trpc.submission.createBlankManuscript.useMutation()
  const complianceM        = trpc.submission.updateCompliance.useMutation()
  const { confirm, ConfirmDialog } = useConfirm()

  const sub = submissionQ.data

  useEffect(() => {
    if (!sub) return
    setCompliance({
      licenseType: (sub as any).licenseType ?? '',
      agreeToCopyright: !!(sub as any).copyrightAgreedAt,
      ethicsStatement: (sub as any).ethicsStatement ?? '',
      trialRegistrationNumber: (sub as any).trialRegistrationNumber ?? '',
      fundingStatement: (sub as any).fundingStatement ?? '',
      coiStatement: (sub as any).coiStatement ?? '',
      dataAvailabilityStatement: (sub as any).dataAvailabilityStatement ?? '',
    })
    // Once per paper: a later refresh must not wipe what's been typed here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sub?.id])

  const complianceValid = !!compliance.licenseType && compliance.agreeToCopyright

  // The journal's licence choices and default (Licence & copyright setup).
  const authorInfoQ = useAuthorInfo((sub as any)?.publicationId)
  const defaultLicence = authorInfoQ.data?.defaultLicence
  React.useEffect(() => {
    if (defaultLicence) setCompliance(c => (c.licenseType ? c : { ...c, licenseType: defaultLicence }))
  }, [defaultLicence])

  const handleManuscriptComplete = async () => {
    setManuscriptReady(true)
    setArtworkOpen(true)
    await submissionQ.refetch()
    toast.success('Manuscript saved. You can optionally upload artwork below.')
  }

  // What the editor opens with for this kind of work (X4).
  const starter = starterDocument(workflowFor((sub as any)?.workflowKey), (sub as any)?.status ?? 'DRAFT')

  const handleOpenEditor = async () => {
    try {
      await createBlankM.mutateAsync({ submissionId })
      toast.success('Blank document created — opening editor…')
      router.push(`/dashboard/submissions/${submissionId}/edit`)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not create blank document')
    }
  }

  const handleAssetComplete = () => {
    // AssetUpload already says what was uploaded.
    setAssetCount(c => c + 1)
  }

  // A book proposal or a chapter is sent without a licence: that is agreed
  // with the contract (X4). Journal articles still need one.
  const needsLicence = movesFrom(workflowFor((sub as any)?.workflowKey), (sub as any)?.status ?? 'DRAFT', 'submit')[0]?.gates?.includes('licence') ?? true

  const stagedMessage = (name: string) =>
    `"${name}" is chosen but not uploaded yet. Click Upload Artwork to add it, or remove it with ✕.`

  const handleSubmit = async () => {
    if (artworkUploading) {
      toast.error('Wait for the artwork upload to finish, then submit')
      return
    }
    if (stagedArtwork) {
      setArtworkOpen(true)
      toast.error(stagedMessage(stagedArtwork))
      return
    }
    setComplianceTouched(true)
    if (needsLicence && !complianceValid) {
      toast.error('Choose a license and agree to the copyright terms before submitting')
      return
    }
    if (!(await confirm({
      title: 'Submit for review',
      message: "Send this manuscript to the editorial team? You can't edit it again until revisions are requested.",
      confirmLabel: 'Submit',
    }))) return
    try {
      if (needsLicence || complianceValid) await complianceM.mutateAsync({
        id: submissionId,
        licenseType: compliance.licenseType as any,
        agreeToCopyright: compliance.agreeToCopyright,
        ethicsStatement: compliance.ethicsStatement || undefined,
        trialRegistrationNumber: compliance.trialRegistrationNumber || undefined,
        fundingStatement: compliance.fundingStatement || undefined,
        coiStatement: compliance.coiStatement || undefined,
        dataAvailabilityStatement: compliance.dataAvailabilityStatement || undefined,
      })
      await submitM.mutateAsync({ id: submissionId })
      await submissionQ.refetch()
      toast.success('Submission sent to editorial team!')
      router.push(`/dashboard/submissions/${submissionId}`)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to submit')
    }
  }

  if (submissionQ.isLoading) {
    return (
      <div className="max-w-2xl mx-auto py-8 space-y-4">
        <div className="h-5 w-48 rounded bg-gray-200 animate-pulse" />
        <div className="h-4 w-80 rounded bg-gray-100 animate-pulse" />
        <div className="h-40 rounded-xl bg-gray-100 animate-pulse" />
      </div>
    )
  }

  if (!sub) return <div className="p-8 text-red-600">Submission not found.</div>

  const coAuthors = ((sub as any).coAuthors as any[]) ?? []

  return (
    <div className="max-w-2xl mx-auto py-8 space-y-6">
      {ConfirmDialog}
      {/* Header */}
      <div>
        <Link
          href="/dashboard/submissions"
          className="inline-flex items-center gap-1.5 text-sm text-gray-500 hover:text-gray-700 mb-4"
        >
          <ArrowLeft size={14} /> All submissions
        </Link>
        <h1 className="text-2xl font-bold text-gray-900">Attach Manuscript</h1>
        <p className="text-sm text-gray-500 mt-1">Final step — upload a file or write directly in the editor</p>
        <div className="mt-3 w-full bg-gray-200 rounded-full h-1.5">
          <div className="bg-brand-500 h-1.5 rounded-full w-full" />
        </div>
      </div>

      {/* Submission summary */}
      <div className="rounded-xl border border-gray-200 bg-white p-5 space-y-3">
        <h2 className="text-xs font-semibold uppercase tracking-wide text-gray-400">Submission summary</h2>
        <div>
          <p className="text-xs text-gray-500 mb-0.5">Title</p>
          <p className="text-sm font-semibold text-gray-900">{sub.title}</p>
        </div>
        {sub.abstract && (
          <div>
            <p className="text-xs text-gray-500 mb-0.5">Abstract</p>
            <p className="text-sm text-gray-700 line-clamp-3">{sub.abstract}</p>
          </div>
        )}
        {coAuthors.length > 0 && (
          <div>
            <p className="text-xs text-gray-500 mb-0.5">Co-Authors</p>
            <p className="text-sm text-gray-700">
              {coAuthors.map((co: any) => co.name).join(', ')}
            </p>
          </div>
        )}
        {(sub.keywords as string[]).length > 0 && (
          <div>
            <p className="text-xs text-gray-500 mb-1">Keywords</p>
            <div className="flex flex-wrap gap-1.5">
              {(sub.keywords as string[]).map((kw, i) => (
                <span key={i} className="inline-flex items-center rounded-full bg-brand-50 px-2.5 py-0.5 text-xs font-medium text-brand-700">
                  {kw}
                </span>
              ))}
            </div>
          </div>
        )}
        <div>
          <p className="text-xs text-gray-500">Publication</p>
          <p className="text-sm text-gray-700">{(sub as any).publication?.title ?? '—'}</p>
        </div>
      </div>

      <ExtractedDetails
        sub={sub}
        onUseStatement={(field, value) => { setCompliance(c => ({ ...c, [field]: value })); setDisclosuresOpen(true) }}
      />

      <AuthorKitList publicationId={(sub as any).publicationId} />

      {/* ── Section 1: Manuscript ── */}
      <div className="rounded-xl border border-gray-200 bg-white overflow-hidden">
        {/* Section header */}
        <div className="flex items-center gap-2 px-6 pt-5 pb-4">
          <div className={`flex h-6 w-6 items-center justify-center rounded-full text-xs font-semibold ${manuscriptReady ? 'bg-green-500 text-white' : 'bg-brand-500 text-white'}`}>
            {manuscriptReady ? '✓' : '1'}
          </div>
          <h2 className="text-sm font-semibold text-gray-900">Manuscript</h2>
          <span className="ml-auto text-xs text-gray-400">Required</span>
        </div>

        {manuscriptReady ? (
          <div className="px-6 pb-6 flex flex-col items-center gap-3 text-center">
            <CheckCircle className="h-12 w-12 text-green-500" />
            <div>
              <p className="font-semibold text-gray-900">Manuscript ready</p>
              <p className="text-sm text-gray-500 mt-1">
                {mode === 'upload' ? 'The file passed its upload checks.' : 'Open the editor to continue writing.'}
              </p>
            </div>
            <div className="flex gap-2">
              {mode === 'editor' && (
                <Button size="sm" onClick={() => router.push(`/dashboard/submissions/${submissionId}/edit`)}>
                  Continue in Editor
                </Button>
              )}
              <button
                type="button"
                className="text-xs text-brand-600 underline hover:no-underline"
                onClick={() => { setManuscriptReady(false) }}
              >
                Replace manuscript
              </button>
            </div>
          </div>
        ) : (
          <>
            {/* Mode tabs */}
            <div className="flex border-b border-gray-100 px-6">
              <button
                type="button"
                onClick={() => setMode('upload')}
                className={[
                  'flex items-center gap-2 px-4 py-2.5 text-sm font-medium border-b-2 transition-colors -mb-px',
                  mode === 'upload'
                    ? 'border-brand-500 text-brand-700'
                    : 'border-transparent text-gray-500 hover:text-gray-700',
                ].join(' ')}
              >
                <Upload size={14} />
                Upload a File
              </button>
              <button
                type="button"
                onClick={() => setMode('editor')}
                className={[
                  'flex items-center gap-2 px-4 py-2.5 text-sm font-medium border-b-2 transition-colors -mb-px',
                  mode === 'editor'
                    ? 'border-brand-500 text-brand-700'
                    : 'border-transparent text-gray-500 hover:text-gray-700',
                ].join(' ')}
              >
                <PenLine size={14} />
                Create in Editor
              </button>
            </div>

            {(sub as any).publication?.doubleBlindReview && (
              <p className="mx-6 mt-5 rounded-lg bg-gray-50 px-3 py-2 text-xs text-gray-600">
                This journal uses double-blind review. Reviewers get a copy with your names, emails, ORCID iDs and
                affiliations removed automatically, but please also keep identifying details out of the text — for
                example, cite your own earlier work in the third person (&ldquo;Doe (2020) showed&rdquo;, not
                &ldquo;in our earlier work&rdquo;).
              </p>
            )}

            {/* Upload mode */}
            {mode === 'upload' && (
              <div className="px-6 pb-6 pt-5">
                <FileUpload
                  submissionId={submissionId}
                  onUploadComplete={async () => { await handleManuscriptComplete() }}
                />
              </div>
            )}

            {/* Create-in-editor mode */}
            {mode === 'editor' && (
              <div className="px-6 pb-6 pt-5 space-y-5">
                <div className="rounded-xl border-2 border-dashed border-brand-200 bg-brand-50/40 p-8 text-center space-y-3">
                  <div className="mx-auto h-14 w-14 rounded-full bg-brand-100 flex items-center justify-center">
                    <PenLine className="h-7 w-7 text-brand-600" />
                  </div>
                  <div>
                    <p className="font-semibold text-gray-900">Write directly in OnlyOffice</p>
                    <p className="text-sm text-gray-500 mt-1">
                      {starter === 'blank'
                        ? 'A blank Word-compatible document opens in the browser editor.'
                        : `A Word-compatible document opens in the browser editor, with headings to start your ${STARTER_WORDS[starter]} from.`}
                      {' '}Your work is auto-saved and stored securely.
                    </p>
                  </div>
                  <Button
                    onClick={handleOpenEditor}
                    loading={createBlankM.isPending}
                    disabled={createBlankM.isPending}
                  >
                    Open OnlyOffice Editor
                  </Button>
                </div>

                <ul className="space-y-1.5 text-xs text-gray-500">
                  <li className="flex items-start gap-2"><span className="text-brand-500 font-bold mt-0.5">✓</span>Auto-saves as you type — no data loss on browser close</li>
                  <li className="flex items-start gap-2"><span className="text-brand-500 font-bold mt-0.5">✓</span>Full DOCX compatibility — download at any time</li>
                  <li className="flex items-start gap-2"><span className="text-brand-500 font-bold mt-0.5">✓</span>Return here when finished to submit for review</li>
                </ul>
              </div>
            )}
          </>
        )}
      </div>

      {/* ── Section 2: Artwork (collapsible) ── */}
      <div className="rounded-xl border border-gray-200 bg-white overflow-hidden">
        <button
          type="button"
          onClick={() => setArtworkOpen(o => !o)}
          className="flex w-full items-center gap-2 px-6 py-4 hover:bg-gray-50 transition-colors text-left"
        >
          <div className={`flex h-6 w-6 items-center justify-center rounded-full text-xs font-semibold ${assetCount > 0 ? 'bg-green-500 text-white' : 'bg-gray-200 text-gray-500'}`}>
            {assetCount > 0 ? assetCount : '2'}
          </div>
          <div className="flex-1 min-w-0">
            <p className="text-sm font-semibold text-gray-900">Artwork &amp; Supplementary Files</p>
            <p className="text-xs text-gray-400">
              {assetCount > 0 ? `${assetCount} file${assetCount > 1 ? 's' : ''} added` : 'JPEG · PNG · TIFF · EPS · SVG · PDF — optional'}
            </p>
          </div>
          <span className="text-xs text-gray-400 mr-1">Optional</span>
          {artworkOpen ? <ChevronUp size={16} className="text-gray-400" /> : <ChevronDown size={16} className="text-gray-400" />}
        </button>

        {/* Hidden, not removed, when closed: a chosen file must not vanish. */}
        {(
          <div className={`px-6 pb-6 space-y-4 border-t border-gray-100 pt-4 ${artworkOpen ? '' : 'hidden'}`}>
            <div>
              <p className="text-xs font-medium text-gray-700 mb-2">Asset type</p>
              <div className="grid grid-cols-2 gap-2">
                {ASSET_TYPES.map(({ type, label, description }) => (
                  <button
                    key={type}
                    type="button"
                    onClick={() => setSelectedAssetType(type)}
                    className={[
                      'rounded-lg border-2 px-3 py-2.5 text-left text-sm transition-colors',
                      selectedAssetType === type
                        ? 'border-brand-500 bg-brand-50 text-brand-800'
                        : 'border-gray-200 bg-white text-gray-700 hover:border-gray-300 hover:bg-gray-50',
                    ].join(' ')}
                  >
                    <span className="font-medium">{label}</span>
                    <p className="text-xs text-gray-500 mt-0.5">{description}</p>
                  </button>
                ))}
              </div>
            </div>

            <AssetUpload
              submissionId={submissionId}
              assetType={selectedAssetType}
              onUploadComplete={() => handleAssetComplete()}
              onStagedChange={setStagedArtwork}
              onUploadingChange={setArtworkUploading}
            />
            {stagedArtwork && !artworkUploading && (
              <p role="status" className="text-xs text-amber-700">{stagedMessage(stagedArtwork)}</p>
            )}

            {assetCount > 0 && (
              <p className="text-xs text-gray-500 text-center">
                {assetCount} file{assetCount > 1 ? 's' : ''} added.{' '}
                <Link href={`/dashboard/submissions/${submissionId}/assets`} className="text-brand-600 underline hover:no-underline">
                  Manage all files →
                </Link>
              </p>
            )}
          </div>
        )}
      </div>

      {/* ── Section 3: Compliance & Licensing ── */}
      <div className="rounded-xl border border-gray-200 bg-white overflow-hidden">
        <div className="flex items-center gap-2 px-6 pt-5 pb-4">
          <div className={`flex h-6 w-6 items-center justify-center rounded-full text-xs font-semibold ${complianceValid ? 'bg-green-500 text-white' : 'bg-brand-500 text-white'}`}>
            {complianceValid ? '✓' : '3'}
          </div>
          <h2 className="text-sm font-semibold text-gray-900">Compliance &amp; Licensing</h2>
          <span className="ml-auto text-xs text-gray-400">{needsLicence ? 'Required' : 'Optional now: agreed with the contract'}</span>
        </div>

        <div className="px-6 pb-6 space-y-4">
          <Select
            label="License"
            value={compliance.licenseType}
            onChange={(e) => setCompliance(c => ({ ...c, licenseType: e.target.value }))}
            options={licenceOptions(authorInfoQ.data)}
            error={complianceTouched && !compliance.licenseType ? 'Choose a license for the published article' : undefined}
            required
          />

          <div>
            <label className="flex items-start gap-2 text-sm text-gray-700">
              <input
                type="checkbox"
                className="mt-0.5"
                checked={compliance.agreeToCopyright}
                onChange={(e) => setCompliance(c => ({ ...c, agreeToCopyright: e.target.checked }))}
              />
              I confirm I have the right to publish this work and agree to the selected license and the journal&apos;s copyright/author terms{authorInfoQ.data ? <> (copyright: {authorInfoQ.data.copyrightHolder})</> : null}.
              <span className="text-red-500">*</span>
            </label>
            {complianceTouched && !compliance.agreeToCopyright && (
              <p className="mt-1 text-sm text-red-600">You must agree to the copyright/author terms to submit</p>
            )}
          </div>

          <button
            type="button"
            onClick={() => setDisclosuresOpen(o => !o)}
            className="flex items-center gap-1.5 text-xs font-medium text-brand-600 hover:text-brand-700"
          >
            {disclosuresOpen ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
            Ethics, funding &amp; data availability (optional, but reviewed by editors)
          </button>

          {disclosuresOpen && (
            <div className="space-y-4 border-t border-gray-100 pt-4">
              <TextArea
                label="Ethics statement"
                rows={2}
                value={compliance.ethicsStatement}
                onChange={(e) => setCompliance(c => ({ ...c, ethicsStatement: e.target.value }))}
                placeholder="IRB/IACUC approval, informed consent, or 'Not applicable'"
              />
              <TextArea
                label="Clinical trial registration number (optional)"
                rows={1}
                value={compliance.trialRegistrationNumber}
                onChange={(e) => setCompliance(c => ({ ...c, trialRegistrationNumber: e.target.value }))}
              />
              <TextArea
                label="Funding statement"
                rows={2}
                value={compliance.fundingStatement}
                onChange={(e) => setCompliance(c => ({ ...c, fundingStatement: e.target.value }))}
                placeholder="Grant numbers and funding sources, or 'No funding received'"
              />
              <TextArea
                label="Conflict of interest statement"
                rows={2}
                value={compliance.coiStatement}
                onChange={(e) => setCompliance(c => ({ ...c, coiStatement: e.target.value }))}
                placeholder="Declare any conflicts, or 'The authors declare no conflict of interest'"
              />
              <TextArea
                label="Data / code availability statement"
                rows={2}
                value={compliance.dataAvailabilityStatement}
                onChange={(e) => setCompliance(c => ({ ...c, dataAvailabilityStatement: e.target.value }))}
                placeholder="Where the underlying data or code can be accessed, including any URLs or DOIs"
              />
            </div>
          )}
        </div>
      </div>

      {/* ── Actions ── */}
      <div className="flex items-center justify-between">
        <Button
          variant="secondary"
          onClick={async () => {
            if (stagedArtwork && !(await confirm({
              title: 'Leave without the artwork?',
              message: `"${stagedArtwork}" hasn't been uploaded, so it won't be saved with the draft.`,
              confirmLabel: 'Leave anyway',
            }))) return
            router.push(`/dashboard/submissions/${submissionId}`)
          }}
        >
          Save as Draft
        </Button>

        <Button
          disabled={!manuscriptReady || artworkUploading || submitM.isPending || complianceM.isPending}
          loading={submitM.isPending || complianceM.isPending}
          onClick={handleSubmit}
        >
          Submit for Review →
        </Button>
      </div>

      <p className="text-center text-xs text-gray-400">
        {mode === 'editor'
          ? 'Write in the editor, then return here to submit. Artwork can be added later.'
          : 'Artwork can also be uploaded later from the submission detail page.'}
        {' '}A manuscript is required before submitting.
      </p>
    </div>
  )
}
