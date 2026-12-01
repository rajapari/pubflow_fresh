'use client'

import React from 'react'
import { Button } from './Form'

interface ConfirmOptions {
  title?: string
  message: React.ReactNode
  confirmLabel?: string
  cancelLabel?: string
  danger?: boolean
}

interface ConfirmState extends ConfirmOptions {
  resolve: (ok: boolean) => void
}

// Promise-based replacement for window.confirm() that renders as part of the
// app's own UI (styleable, doesn't block Playwright's automatic dialog handling).
// Usage: const { confirm, ConfirmDialog } = useConfirm(); render {ConfirmDialog}
// once in the page, then `if (!(await confirm({ message: '...' }))) return`.
export function useConfirm() {
  const [state, setState] = React.useState<ConfirmState | null>(null)

  const confirm = React.useCallback((options: ConfirmOptions) => {
    return new Promise<boolean>((resolve) => {
      setState({ ...options, resolve })
    })
  }, [])

  const settle = (ok: boolean) => {
    state?.resolve(ok)
    setState(null)
  }

  const ConfirmDialog = state ? (
    <ConfirmDialogView
      title={state.title}
      message={state.message}
      confirmLabel={state.confirmLabel}
      cancelLabel={state.cancelLabel}
      danger={state.danger}
      onConfirm={() => settle(true)}
      onCancel={() => settle(false)}
    />
  ) : null

  return { confirm, ConfirmDialog }
}

interface PromptOptions {
  title?: string
  message?: React.ReactNode
  label?: string
  placeholder?: string
  confirmLabel?: string
  cancelLabel?: string
  required?: boolean
}

interface PromptState extends PromptOptions {
  resolve: (value: string | null) => void
}

// Same idea as useConfirm, for the one-field-of-text case (e.g. "reason for
// rejection") that used to be a native window.prompt().
export function usePrompt() {
  const [state, setState] = React.useState<PromptState | null>(null)

  const prompt = React.useCallback((options: PromptOptions = {}) => {
    return new Promise<string | null>((resolve) => {
      setState({ ...options, resolve })
    })
  }, [])

  const settle = (value: string | null) => {
    state?.resolve(value)
    setState(null)
  }

  const PromptDialog = state ? (
    <PromptDialogView
      title={state.title}
      message={state.message}
      label={state.label}
      placeholder={state.placeholder}
      confirmLabel={state.confirmLabel}
      cancelLabel={state.cancelLabel}
      required={state.required}
      onSubmit={(value) => settle(value)}
      onCancel={() => settle(null)}
    />
  ) : null

  return { prompt, PromptDialog }
}

function PromptDialogView({
  title,
  message,
  label,
  placeholder,
  confirmLabel = 'Submit',
  cancelLabel = 'Cancel',
  required,
  onSubmit,
  onCancel,
}: {
  title?: string
  message?: React.ReactNode
  label?: string
  placeholder?: string
  confirmLabel?: string
  cancelLabel?: string
  required?: boolean
  onSubmit: (value: string) => void
  onCancel: () => void
}) {
  const [value, setValue] = React.useState('')
  const inputRef = React.useRef<HTMLInputElement>(null)

  React.useEffect(() => {
    inputRef.current?.focus()
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCancel()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onCancel])

  const canSubmit = !required || value.trim().length > 0

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
      role="dialog"
      aria-modal="true"
      onClick={onCancel}
    >
      <form
        className="w-full max-w-sm rounded-xl bg-white p-5 shadow-xl"
        onClick={(e) => e.stopPropagation()}
        onSubmit={(e) => { e.preventDefault(); if (canSubmit) onSubmit(value.trim()) }}
      >
        {title && <h2 className="text-base font-semibold text-gray-900 mb-2">{title}</h2>}
        {message && <div className="text-sm text-gray-600 whitespace-pre-wrap mb-3">{message}</div>}
        {label && <label className="block text-xs font-medium text-gray-700 mb-1">{label}</label>}
        <input
          ref={inputRef}
          type="text"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          placeholder={placeholder}
          className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-brand-500"
        />
        <div className="mt-5 flex justify-end gap-2">
          <Button type="button" variant="secondary" onClick={onCancel}>
            {cancelLabel}
          </Button>
          <Button type="submit" disabled={!canSubmit}>
            {confirmLabel}
          </Button>
        </div>
      </form>
    </div>
  )
}

function ConfirmDialogView({
  title,
  message,
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  danger,
  onConfirm,
  onCancel,
}: {
  title?: string
  message: React.ReactNode
  confirmLabel?: string
  cancelLabel?: string
  danger?: boolean
  onConfirm: () => void
  onCancel: () => void
}) {
  React.useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCancel()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onCancel])

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
      role="dialog"
      aria-modal="true"
      onClick={onCancel}
    >
      <div
        className="w-full max-w-sm rounded-xl bg-white p-5 shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        {title && <h2 className="text-base font-semibold text-gray-900 mb-2">{title}</h2>}
        <div className="text-sm text-gray-600 whitespace-pre-wrap">{message}</div>
        <div className="mt-5 flex justify-end gap-2">
          <Button type="button" variant="secondary" onClick={onCancel}>
            {cancelLabel}
          </Button>
          <Button type="button" variant={danger ? 'danger' : 'primary'} onClick={onConfirm} autoFocus>
            {confirmLabel}
          </Button>
        </div>
      </div>
    </div>
  )
}
