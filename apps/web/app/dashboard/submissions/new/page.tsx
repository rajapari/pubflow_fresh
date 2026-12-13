'use client'

import { useState } from 'react'
import { useForm, useFieldArray } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { z } from 'zod'
import { OptionalOrcidSchema, startableWorkflows } from '@pubflow/types'
import { trpc } from '@/lib/trpc-client'
import { FormField, TextArea, Select, Button } from '@/components/ui/Form'
import { toast } from 'sonner'
import { useRouter } from 'next/navigation'
import { AlertCircle } from 'lucide-react'
import { AuthorKitList } from '@/components/ui/AuthorJournalInfo'

const CreateSubmissionSchema = z.object({
  publicationId: z.string().min(1, 'Please select a publication').uuid('Please select a publication'),
  title:    z.string().min(1, 'Title is required').min(10, 'Title must be at least 10 characters').max(500),
  abstract: z.preprocess(
    v => (v === '' ? undefined : v),
    z.string().min(50, 'Abstract must be at least 50 characters').max(5000).optional()
  ),
  keywords: z.array(z.string().min(2, 'Keywords must be at least 2 characters').max(50)).min(1, 'Add at least one keyword').max(10),
  coAuthors: z.array(z.object({
    name:        z.string().min(1, 'Name required'),
    email:       z.string().email('Valid email required'),
    affiliation: z.string().optional(),
    orcid:       OptionalOrcidSchema,
  })).default([]),
  // Optional: submit to an open special issue (its guest editors handle it).
  targetIssueId: z.preprocess(v => (v === '' ? undefined : v), z.string().uuid().optional()),
  // Book lists: which kind of book (a workflow key), or 'part' for a
  // chapter, entry or volume of a book or set already under way.
  workflowKey: z.preprocess(v => (v === '' ? undefined : v), z.string().optional()),
  parentId: z.preprocess(v => (v === '' ? undefined : v), z.string().uuid().optional()),
  partWorkflow: z.preprocess(v => (v === '' ? undefined : v), z.string().optional()),
}).refine(d => d.workflowKey !== 'part' || d.parentId, { path: ['parentId'], message: 'Choose the book this is part of' })

type FormData = z.infer<typeof CreateSubmissionSchema>

// Fields that belong to each step (used for per-step validation)
const STEP_FIELDS: Record<number, (keyof FormData)[]> = {
  1: ['publicationId', 'title', 'parentId'],
  2: ['abstract', 'keywords'],
  3: ['coAuthors'],
}

const STEPS = ['Publisher & Title', 'Abstract & Keywords', 'Co-Authors']

export default function NewSubmissionPage() {
  const router  = useRouter()
  const [step, setStep] = useState(1)
  const [keywordInput, setKeywordInput] = useState('')

  const {
    register,
    control,
    handleSubmit,
    watch,
    setValue,
    trigger,
    formState: { errors, isSubmitting },
  } = useForm<FormData>({
    resolver: zodResolver(CreateSubmissionSchema),
    defaultValues: {
      publicationId: '',
      title:    '',
      abstract: '',
      keywords: [],
      coAuthors: [],
      targetIssueId: '',
      workflowKey: '',
      parentId: '',
      partWorkflow: '',
    },
  })

  const { fields: coAuthorFields, append: addCoAuthor, remove: removeCoAuthor } = useFieldArray({
    control,
    name: 'coAuthors',
  })

  const keywords       = watch('keywords')
  const selectedPubId  = watch('publicationId')
  const [publisherId, setPublisherId] = useState('')

  // One query returns the whole publisher → journal tree; the journal
  // dropdown is filtered client-side by the chosen publisher.
  const catalogQ   = trpc.publication.listGrouped.useQuery(undefined, {
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
  })
  const publishers   = catalogQ.data ?? []
  const selectedPublisher = publishers.find(p => p.id === publisherId)
  const journals     = selectedPublisher?.publications ?? []
  const selectedPub  = journals.find(j => j.id === selectedPubId)

  const handlePublisherChange = (e: React.ChangeEvent<HTMLSelectElement>) => {
    setPublisherId(e.target.value)
    // A journal from another publisher is no longer valid
    setValue('publicationId', '', { shouldValidate: false })
  }

  const specialQ = trpc.issue.openSpecialIssues.useQuery(
    { publicationId: selectedPubId }, { enabled: !!selectedPub },
  )
  const specialIssues = specialQ.data ?? []
  const isBook = selectedPub?.type === 'BOOK' || selectedPub?.type === 'BOOK_SERIES'
  const parentsQ = trpc.submission.openParents.useQuery(
    { publicationId: selectedPubId }, { enabled: !!selectedPub && isBook },
  )
  const parents = parentsQ.data ?? []
  const bookFlows = isBook ? startableWorkflows(selectedPub!.type) : []
  const chosenFlow = watch('workflowKey')
  const chosenParent = parents.find(p => p.id === watch('parentId'))

  const createSubmission = trpc.submission.create.useMutation()

  // Validate current step's fields before advancing
  const handleNext = async () => {
    const fields = STEP_FIELDS[step]
    const valid  = await trigger(fields as any)
    if (valid) setStep(s => Math.min(3, s + 1))
  }

  const handleAddKeyword = () => {
    const kw = keywordInput.trim()
    if (kw.length >= 2 && keywords.length < 10) {
      setValue('keywords', [...keywords, kw], { shouldValidate: true })
      setKeywordInput('')
    }
  }

  const handleRemoveKeyword = (index: number) => {
    setValue('keywords', keywords.filter((_, i) => i !== index), { shouldValidate: true })
  }

  const onSubmit = async (data: FormData) => {
    try {
      const { workflowKey, parentId, partWorkflow, ...rest } = data
      const submission = await createSubmission.mutateAsync({
        ...rest,
        // A part follows what its book allows (the first, unless chosen).
        ...(isBook
          ? (workflowKey === 'part' ? { parentId, workflowKey: partWorkflow as never } : { workflowKey: (workflowKey ?? 'book') as never })
          : {}),
      })
      toast.success('Submission created — now upload your manuscript file.')
      router.push(`/dashboard/submissions/${submission.id}/upload`)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to create submission')
    }
  }

  return (
    <div className="max-w-2xl mx-auto py-8">
      {/* Progress header */}
      <div className="mb-8">
        <h1 className="text-2xl font-bold text-gray-900 mb-1">Submit a Manuscript</h1>
        <div className="flex items-center gap-2 mb-3">
          {STEPS.map((label, i) => (
            <div key={i} className="flex items-center gap-2">
              <div className={[
                'flex h-6 w-6 items-center justify-center rounded-full text-xs font-semibold',
                step > i + 1  ? 'bg-brand-500 text-white'
                : step === i + 1 ? 'bg-brand-500 text-white'
                : 'bg-gray-200 text-gray-500',
              ].join(' ')}>
                {step > i + 1 ? '✓' : i + 1}
              </div>
              <span className={`text-xs font-medium ${step === i + 1 ? 'text-gray-900' : 'text-gray-400'}`}>
                {label}
              </span>
              {i < 2 && <span className="text-gray-300 mx-1">›</span>}
            </div>
          ))}
        </div>
        <div className="w-full bg-gray-200 rounded-full h-1.5">
          <div
            className="bg-brand-500 h-1.5 rounded-full transition-all"
            style={{ width: `${(step / 3) * 100}%` }}
          />
        </div>
      </div>

      <form onSubmit={handleSubmit(onSubmit)} className="space-y-6 rounded-xl border border-gray-200 bg-white p-6">

        {/* Step 1: Publisher & Title */}
        {step === 1 && (
          <div className="space-y-4">
            <h2 className="text-base font-semibold text-gray-900">Publisher & Title</h2>

            <Select
              label="Publisher"
              value={publisherId}
              onChange={handlePublisherChange}
              options={publishers.map(p => ({ value: p.id, label: p.name }))}
              disabled={catalogQ.isLoading}
              required
            />
            {catalogQ.isLoading && (
              <p className="text-xs text-gray-400 animate-pulse">Loading publishers…</p>
            )}
            {catalogQ.isError && (
              <p className="text-xs text-red-600">
                Could not load the publisher catalogue.{' '}
                <button type="button" className="underline" onClick={() => catalogQ.refetch()}>Retry</button>
              </p>
            )}
            {!catalogQ.isLoading && !catalogQ.isError && publishers.length === 0 && (
              <p className="text-xs text-amber-600">No publishers found. Please contact your administrator.</p>
            )}

            <Select
              label={selectedPublisher ? `Journal / Title (${selectedPublisher.name})` : 'Journal / Title'}
              {...register('publicationId')}
              options={journals.map(j => ({ value: j.id, label: j.title }))}
              error={errors.publicationId?.message}
              disabled={!publisherId}
              required
            />
            {!publisherId && (
              <p className="text-xs text-gray-400">Select a publisher to see its journals and book programs.</p>
            )}

            {/* Journal info card */}
            {selectedPub && (
              <div className="rounded-lg border border-gray-200 bg-gray-50 p-3 space-y-1">
                <div className="flex items-start justify-between gap-2">
                  <p className="text-xs font-semibold text-gray-800">{selectedPub.title}</p>
                  <span className="shrink-0 text-xs text-gray-400 uppercase tracking-wide">{selectedPub.type}</span>
                </div>
                {(selectedPub.issn || selectedPub.isbn) && (
                  <p className="text-xs text-gray-500">
                    {selectedPub.issn ? `ISSN ${selectedPub.issn}` : `ISBN ${selectedPub.isbn}`}
                  </p>
                )}
                {selectedPub.description && (
                  <p className="text-xs text-gray-600">{selectedPub.description}</p>
                )}
              </div>
            )}

            {/* Submission guidelines for the selected publication */}
            {selectedPub?.submissionGuidelines && (
              <div className="rounded-lg border border-amber-200 bg-amber-50 p-4">
                <div className="flex items-center gap-2 mb-2">
                  <AlertCircle size={14} className="text-amber-600 shrink-0" />
                  <p className="text-xs font-semibold text-amber-800">Submission Guidelines</p>
                </div>
                <pre className="text-xs text-amber-900 whitespace-pre-wrap font-sans leading-relaxed">
                  {selectedPub.submissionGuidelines}
                </pre>
                <p className="mt-2 text-xs text-amber-700 font-medium">
                  Please read the guidelines above before continuing.
                </p>
              </div>
            )}

            {selectedPub && <AuthorKitList publicationId={selectedPub.id} />}

            {isBook && (
              <div className="space-y-1">
                <Select
                  label="What are you submitting?"
                  {...register('workflowKey')}
                  options={[
                    ...bookFlows.map(w => ({ value: w.key, label: w.name })),
                    ...(parents.length ? [{ value: 'part', label: 'Part of a book under way (chapter, entry or volume)' }] : []),
                  ]}
                />
                <p className="text-xs text-gray-400">Leave blank for a monograph. Books start with a proposal or sample, which the editors review before a contract.</p>
              </div>
            )}

            {isBook && chosenFlow === 'part' && (
              <Select
                label="Part of"
                {...register('parentId')}
                options={parents.map(p => ({ value: p.id, label: `${p.title} (${p.kind}: add a ${p.noun})` }))}
                error={errors.parentId?.message}
              />
            )}

            {isBook && chosenFlow === 'part' && chosenParent && chosenParent.partWorkflows.length > 1 && (
              <Select
                label={`Kind of ${chosenParent.noun}`}
                {...register('partWorkflow')}
                options={chosenParent.partWorkflows.map(w => ({ value: w.key, label: w.name }))}
              />
            )}

            {selectedPub && !isBook && specialIssues.length > 0 && (
              <div className="space-y-1">
                <Select
                  label="Special issue"
                  {...register('targetIssueId')}
                  options={specialIssues.map(i => ({
                    value: i.id,
                    label: `${i.title ?? `Special issue ${i.year}`}${i.submissionDeadline ? ` (until ${new Date(i.submissionDeadline).toLocaleDateString()})` : ''}`,
                  }))}
                />
                <p className="text-xs text-gray-400">Optional: leave blank for a regular submission. Special-issue papers are handled by its guest editors.</p>
              </div>
            )}

            <FormField
              label="Title"
              {...register('title')}
              placeholder="Enter the full manuscript title (min 10 characters)"
              error={errors.title?.message}
              required
            />
          </div>
        )}

        {/* Step 2: Abstract & Keywords */}
        {step === 2 && (
          <div className="space-y-5">
            <h2 className="text-base font-semibold text-gray-900">Abstract & Keywords</h2>
            <TextArea
              label="Abstract"
              {...register('abstract')}
              placeholder="Summarise your manuscript (50–5000 characters)"
              rows={6}
              error={errors.abstract?.message}
            />

            <div>
              <label className="block text-xs font-medium text-gray-700 mb-1.5">
                Keywords <span className="text-gray-400">(1–10 required)</span>
              </label>
              <div className="flex gap-2">
                <input
                  type="text"
                  value={keywordInput}
                  onChange={(e) => setKeywordInput(e.target.value)}
                  placeholder="Type a keyword and press Enter or Add"
                  className="flex-1 rounded-lg border border-gray-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-brand-500"
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') { e.preventDefault(); handleAddKeyword() }
                  }}
                />
                <Button type="button" onClick={handleAddKeyword} disabled={keywordInput.trim().length < 2 || keywords.length >= 10}>
                  Add
                </Button>
              </div>

              {(errors.keywords?.message || (errors.keywords as any)?.root?.message) && (
                <div className="mt-1.5 flex items-center gap-1 text-xs text-red-600">
                  <AlertCircle size={12} />
                  {errors.keywords?.message ?? (errors.keywords as any)?.root?.message}
                </div>
              )}

              <div className="mt-2 flex flex-wrap gap-2 min-h-[2rem]">
                {keywords.length === 0 ? (
                  <span className="text-xs text-gray-400 italic">No keywords added yet</span>
                ) : keywords.map((kw, idx) => (
                  <span
                    key={idx}
                    className="inline-flex items-center gap-1.5 rounded-full bg-brand-100 px-3 py-1 text-xs font-medium text-brand-800"
                  >
                    {kw}
                    <button
                      type="button"
                      onClick={() => handleRemoveKeyword(idx)}
                      className="hover:text-red-600 leading-none"
                    >
                      ×
                    </button>
                  </span>
                ))}
              </div>
              <p className="mt-1 text-xs text-gray-400">{keywords.length}/10 keywords added</p>
            </div>
          </div>
        )}

        {/* Step 3: Co-Authors */}
        {step === 3 && (
          <div className="space-y-4">
            <div className="flex items-center justify-between">
              <h2 className="text-base font-semibold text-gray-900">Co-Authors</h2>
              <span className="text-xs text-gray-400">Optional</span>
            </div>

            {coAuthorFields.length === 0 && (
              <p className="text-sm text-gray-500">No co-authors added. You can leave this section blank if you are the sole author.</p>
            )}

            {coAuthorFields.map((field, idx) => (
              <div key={field.id} className="rounded-lg border border-gray-200 p-4 space-y-3">
                <div className="flex items-center justify-between">
                  <h3 className="text-sm font-medium text-gray-800">Co-Author {idx + 1}</h3>
                  <button
                    type="button"
                    onClick={() => removeCoAuthor(idx)}
                    className="text-xs text-red-500 hover:text-red-700"
                  >
                    Remove
                  </button>
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <FormField
                    label="Full Name"
                    {...register(`coAuthors.${idx}.name`)}
                    placeholder="Full name"
                    error={errors.coAuthors?.[idx]?.name?.message}
                  />
                  <FormField
                    label="Email"
                    {...register(`coAuthors.${idx}.email`)}
                    type="email"
                    placeholder="email@example.com"
                    error={errors.coAuthors?.[idx]?.email?.message}
                  />
                </div>
                <FormField
                  label="Affiliation (optional)"
                  {...register(`coAuthors.${idx}.affiliation`)}
                  placeholder="University or institution"
                />
                <FormField
                  label="ORCID (optional)"
                  {...register(`coAuthors.${idx}.orcid`)}
                  placeholder="0000-0000-0000-0000"
                  error={errors.coAuthors?.[idx]?.orcid?.message}
                />
              </div>
            ))}

            <Button
              type="button"
              variant="secondary"
              onClick={() => addCoAuthor({ name: '', email: '', affiliation: '', orcid: '' })}
            >
              + Add Co-Author
            </Button>
          </div>
        )}

        {/* Navigation */}
        <div className="flex justify-between pt-4 border-t border-gray-100">
          <Button
            type="button"
            variant="secondary"
            onClick={() => setStep(s => Math.max(1, s - 1))}
            disabled={step === 1}
          >
            ← Previous
          </Button>

          {step < 3 ? (
            <Button key="next" type="button" onClick={handleNext}>
              Next →
            </Button>
          ) : (
            <Button key="submit" type="submit" loading={isSubmitting}>
              Create Submission
            </Button>
          )}
        </div>
      </form>
    </div>
  )
}
