import { currentSignal } from '../cancel.js'
import type { TagMap } from '../drivers/ITagDriver.js'
import { driverFor } from '../drivers/index.js'
import { readTags, updateTags } from '../tagWriter.js'
import { getAllTracks, getDb, getTrackByPath } from '../db.js'
import { rescanFile } from '../scanner.js'
import { errorDetails, log } from '../eventLog.js'

export function differingTags(expected: TagMap, actual: TagMap): string[] {
  const values = (v: string | string[] | undefined) => v === undefined ? [] : Array.isArray(v) ? v : [v]
  return Object.keys(expected).filter(key => {
    const a = values(expected[key])
    const b = values(actual[key])
    return a.length !== b.length || a.some((value, i) => value !== b[i])
  })
}

function parseTags(json: string): TagMap {
  const tags: unknown = JSON.parse(json)
  if (!tags || typeof tags !== 'object' || Array.isArray(tags) ||
      Object.values(tags).some(value => typeof value !== 'string' &&
        (!Array.isArray(value) || !value.every(item => typeof item === 'string')))) {
    throw new Error('Invalid stored tags')
  }
  return tags as TagMap
}

export interface TagAuditResult {
  path: string
  differing: string[]
  error?: string
}

/** Stops between files when the job is cancelled, with the files done so far. */
export async function auditTags(paths?: string[], repair = false, onProgress?: (done: number, total: number) => void): Promise<TagAuditResult[]> {
  const db = getDb()
  const rows = paths ? paths.map(p => ({ path: p, row: getTrackByPath(db, p) })) :
    getAllTracks(db).map(row => ({ path: row.path, row }))
  const results: TagAuditResult[] = []
  onProgress?.(0, rows.length)
  for (const { path, row } of rows) {
    if (currentSignal()?.aborted) break
    onProgress?.(results.length, rows.length)
    try {
      if (!row) throw new Error('Track is no longer in the library')
      const expected = parseTags(row.tags_json)
      const actual = await readTags(path)
      const differing = differingTags(expected, actual)
      if (repair && differing.length) {
        const changes: TagMap = Object.fromEntries(differing.map(key => [key, expected[key]]))
        if (/\.(mp3|m4a)$/i.test(path) && Object.values(changes).some(v => Array.isArray(v) && v.length > 1)) {
          throw new Error('Multiple values cannot be written safely for this format')
        }
        const { after } = await updateTags(path, changes, { source: 'tags', reason: 'Tags repaired from the library database' })
        const remaining = differingTags(expected, after)
        if (remaining.length) throw new Error(`Tags still differ after writing: ${remaining.join(', ')}`)
        await rescanFile(path, driverFor(path))
        results.push({ path, differing: [] })
      } else {
        results.push({ path, differing })
      }
    } catch (error) {
      if (repair) log.warn('tags', `Tags not repaired: ${(error as Error).message}`, { path, details: errorDetails(error) })
      results.push({ path, differing: [], error: (error as Error).message })
    }
  }
  onProgress?.(results.length, rows.length)
  return results
}
