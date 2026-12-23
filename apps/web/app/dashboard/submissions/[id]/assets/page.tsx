'use client'

import { useState } from 'react'
import { useParams } from 'next/navigation'
import { trpc } from '@/lib/trpc-client'
import { AssetUpload, detectAssetMime } from '@/components/ui/AssetUpload'
import { acceptedAssetMimeTypes } from '@pubflow/types'
import { toast } from 'sonner'
import { Button } from '@/components/ui/Form'
import { StatusBadge } from '@/components/ui/StatusBadge'
import { AltText, AssetReasons, FigureDetailsEditor, VectorPdf, approveWarning } from '@/components/ui/AssetReasons'
import { Loader, AlertCircle, CheckCircle, X } from 'lucide-react'
import { useAuth } from '@/hooks/useAuth'
import { useConfirm, usePrompt } from '@/components/ui/ConfirmDialog'

// Mirrors asset.ts's ASSET_EDITOR_ROLES — approve/reject are editor-only on
// the backend, but this page is reachable by the submission's own author
// (to upload/manage their figures), who would otherwise see buttons that
// always 403.
const ASSET_EDITOR_ROLES = ['SUPER_ADMIN', 'ARTWORK_EDITOR', 'SECTION_EDITOR', 'PRODUCTION_EDITOR', 'VENDOR_MANAGER', 'EDITOR_IN_CHIEF']

export default function AssetsPage() {
  const params = useParams()
  const submissionId = params.id as string
  const [activeTab, setActiveTab] = useState<'upload' | 'manage'>('upload')
  const [assetType, setAssetType] = useState<'FIGURE' | 'TABLE' | 'SUPPLEMENTARY' | 'GRAPHICAL_ABSTRACT' | 'COVER'>('FIGURE')
  const [uploading, setUploading] = useState(false)
  const { user } = useAuth()
  const isAssetEditor = !!user && ASSET_EDITOR_ROLES.includes(user.role)
  const { confirm, ConfirmDialog } = useConfirm()
  const { prompt, PromptDialog } = usePrompt()

  const assetsQuery = trpc.asset.listForSubmission.useQuery({ submissionId })
  const approveMutation = trpc.asset.approve.useMutation()
  const rejectMutation = trpc.asset.reject.useMutation()
  const deleteMutation = trpc.asset.delete.useMutation()
  const getUrlMutation = trpc.asset.getUploadUrl.useMutation()
  const confirmMutation = trpc.asset.confirmUpload.useMutation()
  const [replacing, setReplacing] = useState<string | null>(null)

  // OBS-26: a replacement goes into the same figure, so its label, caption
  // and alt text stay (removing it and uploading again lost them), and the
  // artwork editor is told it has come.
  const handleReplace = async (asset: { id: string; assetType: string }, file: File) => {
    type AssetType = 'FIGURE' | 'TABLE' | 'SUPPLEMENTARY' | 'GRAPHICAL_ABSTRACT' | 'COVER'
    const type = asset.assetType as AssetType
    const mimeType = detectAssetMime(file, acceptedAssetMimeTypes(type))
    setReplacing(asset.id)
    try {
      const { url, minioKey } = await getUrlMutation.mutateAsync({ submissionId, filename: file.name, mimeType, assetType: type })
      const put = await fetch(url, { method: 'PUT', headers: { 'Content-Type': mimeType }, body: file })
      if (!put.ok) throw new Error(`Upload failed (HTTP ${put.status})`)
      await confirmMutation.mutateAsync({ submissionId, assetId: asset.id, minioKey, filename: file.name, mimeType, fileSizeBytes: file.size, assetType: type })
      toast.success('Replacement uploaded. The artwork editor has been told.')
      assetsQuery.refetch()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not upload the replacement')
    } finally { setReplacing(null) }
  }

  const handleApprove = async (asset: { id: string; filename: string; metadata?: unknown }) => {
    const warning = approveWarning(asset)
    if (warning && !(await confirm(warning))) return
    try {
      await approveMutation.mutateAsync({ id: asset.id })
      assetsQuery.refetch()
    } catch (err) {
      console.error('Failed to approve asset:', err)
    }
  }

  const handleReject = async (assetId: string) => {
    const reason = await prompt({ title: 'Reject Asset', label: 'Reason for rejection', confirmLabel: 'Reject', required: true })
    if (!reason) return

    try {
      await rejectMutation.mutateAsync({ id: assetId, reason })
      assetsQuery.refetch()
    } catch (err) {
      console.error('Failed to reject asset:', err)
    }
  }

  const handleDelete = async (assetId: string) => {
    if (!(await confirm({ title: 'Delete Asset', message: 'Are you sure you want to delete this asset?', confirmLabel: 'Delete', danger: true }))) return

    try {
      await deleteMutation.mutateAsync({ id: assetId })
      assetsQuery.refetch()
    } catch (err) {
      console.error('Failed to delete asset:', err)
    }
  }

  const assetTypeLabels: Record<string, string> = {
    FIGURE: '📊 Figure',
    TABLE: '📋 Table',
    SUPPLEMENTARY: '📎 Supplementary',
    GRAPHICAL_ABSTRACT: '🖼️ Graphical abstract',
    COVER: '🎨 Cover',
  }

  return (
    <div className="space-y-6">
      {ConfirmDialog}
      {PromptDialog}
      <div>
        <h1 className="text-3xl font-bold text-gray-900">Artwork Management</h1>
        <p className="text-gray-600 mt-2">Upload and manage figures, tables, and other assets for your submission</p>
      </div>

      {/* Tabs */}
      <div className="flex gap-4 border-b border-gray-200">
        <button
          onClick={() => setActiveTab('upload')}
          className={`px-4 py-2 font-medium transition-colors ${
            activeTab === 'upload'
              ? 'text-blue-600 border-b-2 border-blue-600'
              : 'text-gray-600 hover:text-gray-900'
          }`}
        >
          Upload Asset
        </button>
        <button
          onClick={() => setActiveTab('manage')}
          className={`px-4 py-2 font-medium transition-colors ${
            activeTab === 'manage'
              ? 'text-blue-600 border-b-2 border-blue-600'
              : 'text-gray-600 hover:text-gray-900'
          }`}
        >
          Manage Assets {assetsQuery.data && `(${assetsQuery.data.length})`}
        </button>
      </div>

      {/* Upload Tab */}
      {activeTab === 'upload' && (
        <div className="bg-white rounded-lg border border-gray-200 p-6">
          <div className="mb-6 space-y-3">
            <h2 className="text-lg font-semibold text-gray-900">Select Asset Type</h2>
            <div role="group" aria-label="Asset type" className="grid grid-cols-2 md:grid-cols-5 gap-3">
              {(
                ['FIGURE', 'TABLE', 'SUPPLEMENTARY', 'GRAPHICAL_ABSTRACT', 'COVER'] as const
              ).map(type => (
                <button
                  key={type}
                  type="button"
                  onClick={() => setAssetType(type)}
                  disabled={uploading}
                  aria-pressed={assetType === type}
                  className={`p-3 rounded-lg border-2 transition-colors disabled:opacity-50 ${
                    assetType === type ? 'border-blue-600 bg-blue-50 font-medium text-blue-700' : 'border-gray-300 hover:border-blue-500 hover:bg-blue-50'}`}
                >
                  {assetTypeLabels[type]}
                </button>
              ))}
            </div>
          </div>

          <AssetUpload
            submissionId={submissionId}
            assetType={assetType}
            onUploadingChange={setUploading}
            onUploadComplete={() => {
              assetsQuery.refetch()
              setActiveTab('manage')
            }}
          />
        </div>
      )}

      {/* Manage Tab */}
      {activeTab === 'manage' && (
        <div className="space-y-4">
          {assetsQuery.isLoading ? (
            <div className="flex justify-center py-12">
              <Loader className="h-8 w-8 animate-spin text-gray-400" />
            </div>
          ) : assetsQuery.data && assetsQuery.data.length > 0 ? (
            (assetsQuery.data as any[]).map((asset: any) => (
              <div key={asset.id} className="bg-white rounded-lg border border-gray-200 p-4">
                <div className="flex items-start justify-between gap-4">
                  <div className="flex-1 space-y-2">
                    <div className="flex items-center gap-2">
                      <h3 className="font-medium text-gray-900">{asset.filename}</h3>
                      <StatusBadge status={asset.status} />
                    </div>
                    <p className="text-sm text-gray-600">{assetTypeLabels[asset.assetType]}</p>
                    {asset.figureLabel && (
                      <p className="text-sm text-gray-700">
                        <span className="font-medium">Label:</span> {asset.figureLabel}
                      </p>
                    )}
                    {asset.caption && (
                      <p className="text-sm text-gray-700">
                        <span className="font-medium">Caption:</span> {asset.caption}
                      </p>
                    )}
                    <AltText asset={asset} />
                    {(isAssetEditor || asset.uploadedBy?.id === user?.id) && (
                      <FigureDetailsEditor asset={asset} onSaved={() => assetsQuery.refetch()} />
                    )}
                    {asset.metadata?.vector?.pdfKey && <VectorPdf assetId={asset.id} />}
                    <div className="flex gap-4 text-xs text-gray-500 mt-2">
                      <span>Size: {(asset.fileSizeBytes / 1024 / 1024).toFixed(2)} MB</span>
                      {asset.dpi && <span>DPI: {asset.dpi}</span>}
                      {asset.width && asset.height && (
                        <span>
                          Dimensions: {asset.width}×{asset.height}px
                        </span>
                      )}
                    </div>
                  </div>

                  {asset.status !== 'APPROVED' && asset.status !== 'PROCESSING' && (
                    <div className="flex gap-2">
                      {isAssetEditor && (
                        <>
                          <Button onClick={() => handleApprove(asset)} variant="outline" size="sm">
                            <CheckCircle className="h-4 w-4 mr-1" />
                            Approve
                          </Button>
                          <Button onClick={() => handleReject(asset.id)} variant="outline" size="sm">
                            <AlertCircle className="h-4 w-4 mr-1" />
                            Reject
                          </Button>
                        </>
                      )}
                      {(isAssetEditor || asset.uploadedBy?.id === user?.id) && (
                        <Button onClick={() => handleDelete(asset.id)} variant="outline" size="sm">
                          <X className="h-4 w-4 mr-1" />
                          Delete
                        </Button>
                      )}
                    </div>
                  )}

                  {asset.status === 'NEEDS_REVISION' && (
                    <div className="space-y-2">
                      <p className="text-sm text-yellow-700 font-medium">Needs revision — see the reasons below</p>
                      {(isAssetEditor || asset.uploadedBy?.id === user?.id) && (
                        <label className={`inline-flex cursor-pointer items-center rounded-md border border-gray-300 bg-white px-3 py-1.5 text-sm font-medium text-gray-700 hover:bg-gray-50 ${replacing ? 'pointer-events-none opacity-60' : ''}`}>
                          {replacing === asset.id ? <Loader className="mr-1 h-4 w-4 animate-spin" /> : null}
                          Upload a replacement
                          <input
                            type="file" className="sr-only"
                            onChange={e => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void handleReplace(asset, f) }}
                          />
                        </label>
                      )}
                    </div>
                  )}
                </div>
                <AssetReasons metadata={asset.metadata} status={asset.status} className="mt-3" />
              </div>
            ))
          ) : (
            <div className="text-center py-12">
              <p className="text-gray-500">No assets uploaded yet</p>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
