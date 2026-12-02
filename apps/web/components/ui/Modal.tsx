'use client'

import React from 'react'

interface ModalProps {
  onClose: () => void
  children: React.ReactNode
  className?: string
}

// Shared wrapper for the app's many "fixed inset-0 bg-black/40" dialogs —
// none of them closed on Escape or carried dialog semantics for screen
// readers, each having grown independently as its own inline markup.
export function Modal({ onClose, children, className }: ModalProps) {
  React.useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose])

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40"
      role="dialog"
      aria-modal="true"
      onClick={onClose}
    >
      <div
        className={className ?? 'w-full max-w-md rounded-xl bg-white p-6 shadow-xl'}
        onClick={(e) => e.stopPropagation()}
      >
        {children}
      </div>
    </div>
  )
}
