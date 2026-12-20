import { sendJSON, errorMessage } from '../../lib/api.js'

/** PUT /api/tags for one file. */
export const putTags = (path, tags) => sendJSON(`/api/tags?path=${encodeURIComponent(path)}`, 'PUT', tags)

/**
 * Writes files ({ id, path, tags }), a few at a time. Every file is tried,
 * unless `signal` stops it before the next one; returns the ids written and
 * the files that failed, with why. `onProgress(done, total)` follows it.
 */
export async function writeFiles(files, put = putTags, limit = 4, { onProgress, signal } = {}) {
  const written = []
  const failed = []
  let next = 0
  let done = 0
  onProgress?.(0, files.length)
  const worker = async () => {
    while (next < files.length) {
      const f = files[next++]
      if (signal?.aborted) { failed.push({ id: f.id, path: f.path, error: 'Cancelled before this file was written' }); continue }
      try {
        await put(f.path, f.tags)
        written.push(f.id)
      } catch (e) {
        failed.push({ id: f.id, path: f.path, error: errorMessage(e) })
      }
      onProgress?.(++done, files.length)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, files.length) }, worker))
  const order = new Map(files.map((f, i) => [f.id, i]))
  written.sort((a, b) => order.get(a) - order.get(b))
  failed.sort((a, b) => order.get(a.id) - order.get(b.id))
  return { written, failed }
}
