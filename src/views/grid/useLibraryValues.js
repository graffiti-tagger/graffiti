import React from 'react'
import { getJSON } from '../../lib/api.js'

const DEBOUNCE_MS = 150

/** A tag's values in the library that contain q, with track counts, most used first. */
export function useLibraryValues(key, q, { enabled = true, limit = 8 } = {}) {
  const [values, setValues] = React.useState([])
  React.useEffect(() => {
    if (!enabled || !key) { setValues([]); return }
    let live = true
    const t = setTimeout(() => {
      const params = new URLSearchParams({ key, limit: String(limit) })
      if (q && q.trim()) params.set('q', q.trim())
      getJSON(`/api/library/values?${params}`)
        .then(data => { if (live) setValues(Array.isArray(data?.values) ? data.values : []) })
        .catch(() => { if (live) setValues([]) })
    }, DEBOUNCE_MS)
    return () => { live = false; clearTimeout(t) }
  }, [key, q, enabled, limit])
  return values
}

export const tracksLabel = n => `${n} track${n === 1 ? '' : 's'}`
