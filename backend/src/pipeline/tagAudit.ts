import type { TagMap } from '../drivers/ITagDriver.js'
import { driverFor } from '../drivers/index.js'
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

export async function auditTags(paths?: string[], repair = false): Promise<TagAuditResult[]> {
  const db = getDb()
  const rows = paths ? paths.map(p => ({ path: p, row: getTrackByPath(db, p) })) :
    getAllTracks(db).map(row => ({ path: row.path, row }))
  const results: TagAuditResult[] = []
  for (const { path, row } of rows) {
    try {
      if (!row) throw new Error('Track is no longer in the library')
      const expected = parseTags(row.tags_json)
      const driver = driverFor(path)
      const actual = await driver.readTags(path)
      const differing = differingTags(expected, actual)
      if (repair && differing.length) {
        const changes: TagMap = Object.fromEntries(differing.map(key => [key, expected[key]]))
        if (/\.(mp3|m4a)$/i.test(path) && Object.values(changes).some(v => Array.isArray(v) && v.length > 1)) {
          throw new Error('Multiple values cannot be written safely for this format')
        }
        await driver.writeTags(path, changes)
        const remaining = differingTags(expected, await driver.readTags(path))
        if (remaining.length) throw new Error(`Tags still differ after writing: ${remaining.join(', ')}`)
        log.info('tags', 'Tags repaired from the library database', { path, details: { keys: differing } })
        await rescanFile(path, driver)
        results.push({ path, differing: [] })
      } else {
        results.push({ path, differing })
      }
    } catch (error) {
      if (repair) log.warn('tags', `Tags not repaired: ${(error as Error).message}`, { path, details: errorDetails(error) })
      results.push({ path, differing: [], error: (error as Error).message })
    }
  }
  return results
}
