import { sendJSON, errorMessage } from '../../lib/api.js'

/** PUT /api/tags for one file. */
export const putTags = (path, tags) => sendJSON(`/api/tags?path=${encodeURIComponent(path)}`, 'PUT', tags)

/**
 * Writes files ({ id, path, tags }), a few at a time. Every file is tried;
 * returns the ids written and the files that failed, with why.
 */
export async function writeFiles(files, put = putTags, limit = 4) {
  const written = []
  const failed = []
  let next = 0
  const worker = async () => {
    while (next < files.length) {
      const f = files[next++]
      try {
        await put(f.path, f.tags)
        written.push(f.id)
      } catch (e) {
        failed.push({ id: f.id, path: f.path, error: errorMessage(e) })
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, files.length) }, worker))
  const order = new Map(files.map((f, i) => [f.id, i]))
  written.sort((a, b) => order.get(a) - order.get(b))
  failed.sort((a, b) => order.get(a.id) - order.get(b.id))
  return { written, failed }
}
