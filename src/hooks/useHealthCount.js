import React from 'react'
import { getJSON } from '../lib/api.js'
import { fetchAlbumsWithIssues } from '../data/health.js'

// The last count seen, so the badge shows at once when the nav remounts
let lastCount = null

// Albums with issues, for the Health badge. Refreshed on mount, when the
// library changes (gt:library-refresh) and every minute. null until known.
export function useHealthCount() {
  const [count, setCount] = React.useState(lastCount)
  React.useEffect(() => {
    let cancelled = false
    const check = () => fetchAlbumsWithIssues(getJSON)
      .then(n => { lastCount = n; if (!cancelled) setCount(n) })
      .catch(() => {})
    check()
    const id = setInterval(check, 60_000)
    window.addEventListener('gt:library-refresh', check)
    return () => { cancelled = true; clearInterval(id); window.removeEventListener('gt:library-refresh', check) }
  }, [])
  return count
}
