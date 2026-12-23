'use client'

import React, { useState } from 'react'
import { useParams, useRouter } from 'next/navigation'
import { useForm } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { z } from 'zod'
import { Download, RefreshCw } from 'lucide-react'
import { trpc } from '@/lib/trpc-client'
import { FormField, TextArea, Button } from '@/components/ui/Form'
import { formatDate } from '@/lib/utils'
import { toast } from 'sonner'

const SubmitReviewSchema = z.object({
  recommendation: z.enum(['ACCEPT', 'MINOR_REVISION', 'MAJOR_REVISION', 'REJECT']),
  comments: z.string().min(50).max(10000),
  confidentialNotes: z.string().max(5000).optional(),
})

type FormData = z.infer<typeof SubmitReviewSchema>

// Fetches a signed download URL only when clicked. Errors are shown — for a
// double-blind journal the anonymized copy may still be being prepared, and
// the reviewer used to get a button that silently did nothing.
function ManuscriptDownloadButton({ submissionId, blind }: { submissionId: string; blind: boolean }) {
  const utils = trpc.useUtils()
  const [loading, setLoading] = useState(false)

  const download = async () => {
    setLoading(true)
    try {
      const { url } = await utils.submission.getManuscriptDownloadUrl.fetch({ submissionId }, { staleTime: 0 })
      window.open(url, '_blank')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not get the manuscript')
    } finally {
      setLoading(false)
    }
  }

  return (
    <button
      type="button"
      onClick={download}
      disabled={loading}
      className="flex items-center gap-1.5 rounded-lg border border-gray-300 px-3 py-1.5 text-sm font-medium text-brand-700 hover:border-brand-300 hover:bg-brand-50 disabled:opacity-50"
    >
      {loading ? <RefreshCw size={14} className="animate-spin" /> : <Download size={14} />}
      {blind ? 'Download anonymized manuscript' : 'Download Manuscript'}
    </button>
  )
}

const RECOMMENDATIONS = {
  ACCEPT: { label: 'Accept', color: 'green' },
  MINOR_REVISION: { label: 'Minor Revision', color: 'blue' },
  MAJOR_REVISION: { label: 'Major Revision', color: 'amber' },
  REJECT: { label: 'Reject', color: 'red' },
}

export default function SubmitReviewPage() {
  const params = useParams()
  const router = useRouter()
  const reviewId = params.id as string

  const review = trpc.review.byId.useQuery({ id: reviewId })
  const submitMutation = trpc.review.submit.useMutation()
  const utils = trpc.useUtils()

  const {
    register,
    handleSubmit,
    formState: { errors, isSubmitting },
  } = useForm<FormData>({
    resolver: zodResolver(SubmitReviewSchema),
  })

  const onSubmit = async (data: FormData) => {
    try {
      await submitMutation.mutateAsync({
        reviewId,
        ...data,
      })
      toast.success('Review submitted successfully!')
      // Otherwise the list still says "In Progress" from its cached copy.
      await utils.review.invalidate()
      router.push('/dashboard/reviews')
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to submit review'
      toast.error(message)
    }
  }

  if (review.isLoading) return <div className="p-8">Loading...</div>
  if (!review.data) return <div className="p-8">Review not found</div>
  // "Start Review" (review.startReview) moves an ACCEPTED review to
  // IN_PROGRESS — a reviewer who already started is still mid-review, not
  // done, so this page must stay open for them too. The backend's own
  // review.submit accepts both statuses (plus INVITED) already.
  if (!['ACCEPTED', 'IN_PROGRESS'].includes(review.data.status)) {
    return (
      <div className="p-8 text-center">
        <p className="text-red-600">Cannot submit review with status: {review.data.status}</p>
        <Button onClick={() => router.back()} className="mt-4">Go Back</Button>
      </div>
    )
  }

  return (
    <div className="max-w-4xl mx-auto py-8">
      <h1 className="text-3xl font-bold text-gray-900 mb-2">Submit Review</h1>
      <p className="text-gray-600 mb-8">
        Reviewing: <span className="font-medium">{review.data.submission?.title}</span>
      </p>

      <form onSubmit={handleSubmit(onSubmit)} className="space-y-8">
        <div className="bg-white rounded-lg p-6 shadow">
          <div className="flex items-start justify-between gap-4 mb-4">
            <h2 className="text-xl font-semibold text-gray-900">Submission Details</h2>
            {review.data.submission?.id && (
              <ManuscriptDownloadButton submissionId={review.data.submission.id}
                blind={Boolean(review.data.submission.publication?.doubleBlindReview)} />
            )}
          </div>
          {review.data.submission?.publication?.doubleBlindReview && (
            <p className="mb-4 rounded-lg bg-gray-50 px-3 py-2 text-xs text-gray-600">
              This journal uses double-blind review. The file you download has the authors&apos; names, contact
              details and affiliations removed. Please don&apos;t try to identify the authors, and keep your own
              identity out of your report.
            </p>
          )}
          <div className="space-y-3 text-sm">
            <div className="flex justify-between">
              <span className="text-gray-600">Title:</span>
              <span className="font-medium">{review.data.submission?.title}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-gray-600">Author:</span>
              <span className="font-medium">
                {review.data.submission?.author
                  ? `${review.data.submission.author.firstName ?? ''} ${review.data.submission.author.lastName ?? ''}`.trim()
                  : <span className="italic text-gray-500">Hidden — double-blind review</span>}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-gray-600">Submitted:</span>
              <span className="font-medium">
                {review.data.submission?.createdAt ? formatDate(review.data.submission.createdAt) : '—'}
              </span>
            </div>
          </div>
          {review.data.submission?.abstract && (
            <div className="mt-4 pt-4 border-t border-gray-100">
              <p className="text-xs font-semibold uppercase tracking-wide text-gray-400 mb-2">Abstract</p>
              <p className="text-sm leading-relaxed text-gray-700 whitespace-pre-wrap">
                {review.data.submission.abstract}
              </p>
            </div>
          )}
          {(review.data.submission as { responseToReviewers?: string | null } | undefined)?.responseToReviewers && (
            <div className="mt-4 pt-4 border-t border-gray-100">
              <p className="text-xs font-semibold uppercase tracking-wide text-gray-400 mb-2">The author’s response to the reviewers</p>
              <p className="text-sm leading-relaxed text-gray-700 whitespace-pre-wrap">
                {(review.data.submission as { responseToReviewers: string }).responseToReviewers}
              </p>
            </div>
          )}
        </div>

        <div className="bg-white rounded-lg p-6 shadow space-y-6">
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-4">Recommendation</label>
            <div className="grid grid-cols-2 gap-4">
              {(Object.entries(RECOMMENDATIONS) as Array<[string, any]>).map(([value, { label, color }]) => (
                <label key={value} className="flex items-center p-4 border border-gray-200 rounded-lg cursor-pointer hover:bg-gray-50">
                  <input
                    type="radio"
                    value={value}
                    {...register('recommendation')}
                    className="w-4 h-4"
                  />
                  <span className={`ml-3 font-medium text-${color}-700`}>{label}</span>
                </label>
              ))}
            </div>
            {errors.recommendation && (
              <p className="mt-2 text-sm text-red-600">{errors.recommendation.message}</p>
            )}
          </div>

          <TextArea
            label="Comments for Authors"
            placeholder="Provide constructive feedback that will be shared with the authors..."
            rows={8}
            {...register('comments')}
            error={errors.comments?.message}
          />

          <TextArea
            label="Confidential Comments for Editors"
            placeholder="These comments will only be visible to the editors..."
            rows={6}
            {...register('confidentialNotes')}
            error={errors.confidentialNotes?.message}
          />

          <div className="bg-blue-50 border border-blue-200 rounded-lg p-4 text-sm text-blue-800">
            <p className="font-medium mb-2">Review Guidelines</p>
            <ul className="list-disc list-inside space-y-1 text-xs">
              <li>Be professional and constructive in your feedback</li>
              <li>Focus on the quality of the work, not the author</li>
              <li>Provide specific suggestions for improvement</li>
              <li>Highlight both strengths and weaknesses</li>
              <li>Be objective and avoid personal bias</li>
            </ul>
          </div>
        </div>

        <div className="flex gap-3">
          <Button type="submit" loading={isSubmitting}>
            Submit Review
          </Button>
          <Button type="button" variant="secondary" onClick={() => router.back()}>
            Cancel
          </Button>
        </div>
      </form>
    </div>
  )
}
