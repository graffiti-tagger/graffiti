// When a review or expanded panel opens, it can appear below the fold where
// nobody sees it. revealPanel scrolls it into view and moves keyboard and
// screen reader focus to it; useReveal does that each time `open` turns true.
//
//   const ref = useReveal(open)
//   {open && <section ref={ref} aria-label="Review">…</section>}
import React from 'react'

const prefersReducedMotion = () =>
  typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches

/** Scrolls `el` into view (as little as needed) and focuses it. */
export function revealPanel(el, { reducedMotion = prefersReducedMotion() } = {}) {
  if (!el) return
  // A panel is not focusable by default: -1 lets focus() reach it without adding a tab stop
  if (!el.hasAttribute('tabindex')) el.setAttribute('tabindex', '-1')
  el.scrollIntoView?.({ block: 'nearest', behavior: reducedMotion ? 'auto' : 'smooth' })
  el.focus?.({ preventScroll: true })
}

/** A ref for a panel: revealed (revealPanel) each time `open` becomes true. */
export function useReveal(open) {
  const ref = React.useRef(null)
  React.useEffect(() => {
    if (!open) return
    // After layout, so the panel has its size
    const id = requestAnimationFrame(() => revealPanel(ref.current))
    return () => cancelAnimationFrame(id)
  }, [open])
  return ref
}
