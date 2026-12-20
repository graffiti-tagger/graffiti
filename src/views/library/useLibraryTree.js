import React from 'react'
import { getJSON, errorMessage } from '../../lib/api.js'
import { treeUrl } from './libraryApi.js'
import { albumKey } from './treeRows.js'

/**
 * The Library tree, loaded a level at a time: the artists at once, an
 * artist's albums and an album's tracks when asked for (ensureAlbums,
 * ensureTracks). refresh() reloads the artists and what is still in use.
 */
export function useLibraryTree() {
  const [artists, setArtists] = React.useState(null) // { artists, albums, tracks }
  const [error, setError] = React.useState(null)
  const [loading, setLoading] = React.useState(true)
  const [albums, setAlbums] = React.useState({}) // artist → album nodes
  const [tracks, setTracks] = React.useState({}) // albumKey → tracks
  // Loads that failed (key → message) and those under way
  const [failed, setFailed] = React.useState({})
  const pending = React.useRef(new Set())
  const albumsRef = React.useRef(albums)
  const tracksRef = React.useRef(tracks)
  albumsRef.current = albums
  tracksRef.current = tracks

  const loadArtists = React.useCallback(() => {
    setLoading(true)
    return getJSON(treeUrl.artists())
      .then(data => {
        if (!Array.isArray(data?.artists)) throw new Error('Unexpected response from /api/library/tree')
        setArtists(data)
        setError(null)
      })
      .catch(e => setError(errorMessage(e)))
      .finally(() => setLoading(false))
  }, [])

  React.useEffect(() => { loadArtists() }, [loadArtists])

  const fetchInto = React.useCallback((id, url, pick, set) => {
    if (pending.current.has(id)) return
    pending.current.add(id)
    setFailed(f => { if (!(id in f)) return f; const n = { ...f }; delete n[id]; return n })
    getJSON(url)
      .then(data => set(pick(data)))
      .catch(e => {
        // Gone (renamed, deleted): forget it rather than show an error
        if (e?.status === 404) set(null)
        else setFailed(f => ({ ...f, [id]: errorMessage(e) }))
      })
      .finally(() => pending.current.delete(id))
  }, [])

  const setAlbumsOf = React.useCallback((artist, value) => setAlbums(a => {
    const n = { ...a }
    if (value === null) n[artist] = []
    else n[artist] = value
    return n
  }), [])
  const setTracksOf = React.useCallback((key, value) => setTracks(t => ({ ...t, [key]: value === null ? [] : value })), [])

  const ensureAlbums = React.useCallback(artist => {
    if (albumsRef.current[artist]) return
    fetchInto(`a:${artist}`, treeUrl.albums(artist), d => d.albums, v => setAlbumsOf(artist, v))
  }, [fetchInto, setAlbumsOf])

  const ensureTracks = React.useCallback((artist, album) => {
    const key = albumKey(artist, album)
    if (tracksRef.current[key]) return
    fetchInto(`t:${key}`, treeUrl.tracks(artist, album), d => d.tracks, v => setTracksOf(key, v))
  }, [fetchInto, setTracksOf])

  // Reload the artists, and the albums and tracks still in use (keep);
  // drop the rest, to be loaded again when opened.
  const refresh = React.useCallback(({ artists: keepArtists = [], albums: keepAlbums = [] } = {}) => {
    loadArtists()
    const artistSet = new Set(keepArtists)
    const albumSet = new Set(keepAlbums.map(([a, al]) => albumKey(a, al)))
    setAlbums(a => Object.fromEntries(Object.entries(a).filter(([k]) => artistSet.has(k))))
    setTracks(t => Object.fromEntries(Object.entries(t).filter(([k]) => albumSet.has(k))))
    for (const artist of artistSet) {
      fetchInto(`a:${artist}`, treeUrl.albums(artist), d => d.albums, v => setAlbumsOf(artist, v))
    }
    for (const [artist, album] of keepAlbums) {
      const key = albumKey(artist, album)
      fetchInto(`t:${key}`, treeUrl.tracks(artist, album), d => d.tracks, v => setTracksOf(key, v))
    }
  }, [loadArtists, fetchInto, setAlbumsOf, setTracksOf])

  return {
    artists, error, loading, albums, tracks,
    albumsError: artist => failed[`a:${artist}`] ?? null,
    tracksError: (artist, album) => failed[`t:${albumKey(artist, album)}`] ?? null,
    ensureAlbums, ensureTracks, refresh, reloadArtists: loadArtists,
  }
}

/** Library search, run on the server as the user types (debounced), and again when `version` changes; null for a blank query. */
export function useTreeSearch(query, version) {
  const [result, setResult] = React.useState(null)
  const [error, setError] = React.useState(null)
  const seq = React.useRef(0)
  React.useEffect(() => {
    const text = query.trim()
    const mine = ++seq.current
    if (!text) { setResult(null); setError(null); return }
    const id = setTimeout(() => {
      getJSON(treeUrl.search(text))
        .then(data => { if (mine === seq.current) { setResult(data); setError(null) } })
        .catch(e => { if (mine === seq.current) setError(errorMessage(e)) })
    }, 200)
    return () => clearTimeout(id)
  }, [query, version])
  return { result: query.trim() ? result : null, error }
}
