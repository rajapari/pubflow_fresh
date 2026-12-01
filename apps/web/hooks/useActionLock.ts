'use client'
import { useCallback, useRef, useState } from 'react'

// After a row action mutates and the list refetches, a changed/removed row
// can leave a *different* row's identical-looking button sitting exactly
// where the mouse still is — so a fast double-click (or two clicks close
// together) fires the action twice, on two different rows. `loading` on the
// one button that was clicked doesn't help: the second click lands on a
// button that was never loading.
//
// Locking every button wrapped with `guard()` for a short window after any
// one of them fires gives the refetch time to settle before another click
// is honored, regardless of which button receives it.
export function useActionLock(ms = 600) {
  const [locked, setLocked] = useState(false)
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const guard = useCallback(
    <Args extends unknown[]>(fn: (...args: Args) => void) =>
      (...args: Args) => {
        if (locked) return
        setLocked(true)
        if (timeoutRef.current) clearTimeout(timeoutRef.current)
        timeoutRef.current = setTimeout(() => setLocked(false), ms)
        fn(...args)
      },
    [locked, ms]
  )

  return { locked, guard }
}
