// The Library page's requests.
import { sendJSON, errorMessage } from '../../lib/api.js'

const q = params => new URLSearchParams(params).toString()

/** The tree, a level at a time (see backend/src/libraryTree.ts). */
export const treeUrl = {
  artists: () => '/api/library/tree',
  albums: artist => `/api/library/tree/albums?${q({ artist })}`,
  tracks: (artist, album) => `/api/library/tree/tracks?${q({ artist, album })}`,
  paths: artist => `/api/library/tree/paths?${q({ artist })}`,
  search: text => `/api/library/tree/search?${q({ q: text })}`,
}

/** The album artist, artist and album of each file as the index has them; files not in it are left out. */
export const trackAlbums = paths => sendJSON('/api/library/track-albums', 'POST', { paths }).then(d => d?.tracks ?? [])

const putTags = (path, tags) => sendJSON(`/api/tags?path=${encodeURIComponent(path)}`, 'PUT', tags)

/**
 * Writes tags to each file ([{ path, tags }]), a few at a time; which were
 * written and which failed, with why. `onProgress(done, total)` follows it
 * (for a progress overlay); `signal` stops it before the next file.
 */
export async function writeTags(writes, put = putTags, { parallel = 4, onProgress, signal } = {}) {
  const outcome = new Array(writes.length)
  let next = 0
  let done = 0
  onProgress?.(0, writes.length)
  const worker = async () => {
    while (next < writes.length) {
      const i = next++
      if (signal?.aborted) { outcome[i] = 'Cancelled before this file was written'; continue }
      try { await put(writes[i].path, writes[i].tags); outcome[i] = null }
      catch (e) { outcome[i] = errorMessage(e) }
      onProgress?.(++done, writes.length)
    }
  }
  await Promise.all(Array.from({ length: Math.min(parallel, writes.length) }, worker))
  const written = [], failed = []
  outcome.forEach((error, i) => error === null ? written.push(writes[i].path) : failed.push({ path: writes[i].path, error }))
  return { written, failed }
}
