import React from 'react'
import { getJSON, errorMessage } from '../../lib/api.js'
import { tracksParams } from './filters.js'

// Rows are loaded in chunks as the user scrolls towards the end of the grid.
const CHUNK = 200

/**
 * The Grid's rows: filtered, sorted and paged by the server. Each load gets
 * a sequence number and only the newest may update the rows, so a slow
 * response for an older query can't overwrite a newer one.
 */
export function useGridTracks({ filters, search, sortKey, sortDir }) {
  const [tracks, setTracks] = React.useState([])
  const [total, setTotal] = React.useState(0)
  const [libraryPath, setLibraryPath] = React.useState('')
  const [loading, setLoading] = React.useState(true)
  const [loadingMore, setLoadingMore] = React.useState(false)
  const [loadError, setLoadError] = React.useState(null) // { message, append }
  const seq = React.useRef(0)
  const loaded = React.useRef(0)
  loaded.current = tracks.length

  // keep: reload as many rows as are loaded now (after edits) instead of the first chunk.
  // append: load the next chunk after the rows already loaded.
  const load = React.useCallback(({ append = false, keep = false } = {}) => {
    const mine = ++seq.current
    const offset = append ? loaded.current : 0
    const limit = keep ? Math.max(CHUNK, loaded.current) : CHUNK
    if (append) setLoadingMore(true)
    else setLoading(true)
    setLoadError(null)
    return getJSON(`/api/library/tracks?${tracksParams({ filters, search, sortKey, sortDir, limit, offset })}`)
      .then(data => {
        if (mine !== seq.current) return
        if (!Array.isArray(data?.tracks)) throw new Error('Unexpected response from /api/library/tracks')
        if (append) {
          setTracks(prev => {
            const seen = new Set(prev.map(t => t.id))
            return [...prev, ...data.tracks.filter(t => !seen.has(t.id))]
          })
        } else {
          setTracks(data.tracks)
        }
        setLibraryPath(data.libraryPath ?? '')
        setTotal(Number(data.total ?? 0))
      })
      .catch(e => {
        if (mine !== seq.current) return
        setLoadError({ message: errorMessage(e), append })
      })
      .finally(() => {
        if (mine !== seq.current) return
        setLoading(false)
        setLoadingMore(false)
      })
  }, [filters, search, sortKey, sortDir])

  React.useEffect(() => { load() }, [load])

  // The refresh event can fire at any time: reload with the current query.
  const latest = React.useRef(load)
  latest.current = load
  React.useEffect(() => {
    const handler = () => latest.current({ keep: true })
    window.addEventListener('gt:library-refresh', handler)
    return () => window.removeEventListener('gt:library-refresh', handler)
  }, [])

  return {
    tracks, total, libraryPath, loading, loadingMore, loadError,
    hasMore: tracks.length < total,
    loadMore: () => load({ append: true }),
    reload: () => load({ keep: true }),
    retry: () => load(loadError?.append ? { append: true } : { keep: true }),
  }
}
