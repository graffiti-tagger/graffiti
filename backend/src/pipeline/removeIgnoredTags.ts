import { driverFor } from '../drivers/index.js'
import { removeTags } from '../tagWriter.js'
import { rescanFile } from '../scanner.js'
import { logicalTagKey } from '../tagKeys.js'
import { errorDetails, log } from '../eventLog.js'
import { currentSignal, uncancellable } from '../cancel.js'

export interface RemoveIgnoredResult { total: number; changed: number; failed: number; cancelled?: boolean }

/**
 * Deletes the tags whose logical key is in `ignoredKeys` from each file (each
 * key's own name only: ignoring "name:musicbrainz_recordingid" leaves Picard's
 * MUSICBRAINZ_TRACKID), and refreshes the file's database row. Files without
 * such tags are not touched. A job cancel (see jobs.ts) stops between files.
 */
export async function removeIgnoredTags(
  paths: string[],
  ignoredKeys: string[],
  onProgress: (done: number, total: number, path: string) => void = () => {},
): Promise<RemoveIgnoredResult> {
  const ignored = new Set(ignoredKeys.map(k => k.toLowerCase()))
  const result: RemoveIgnoredResult = { total: paths.length, changed: 0, failed: 0 }
  log.info('tags', `Removing ignored tags from ${paths.length} file(s)`, { details: { keys: [...ignored] } })
  const signal = currentSignal()
  for (let i = 0; i < paths.length; i++) {
    if (signal?.aborted) { result.cancelled = true; break }
    const filePath = paths[i]
    try {
      await uncancellable(async () => {
        const { changes } = await removeTags(filePath, current => Object.keys(current).filter(k => ignored.has(logicalTagKey(k))),
          { source: 'tags', reason: 'Ignored tags removed', level: 'debug' })
        if (changes.length) {
          await rescanFile(filePath, driverFor(filePath))
          result.changed++
        }
      })
    } catch (err) {
      result.failed++
      log.warn('tags', `Ignored tags not removed: ${(err as Error).message}`, { path: filePath, details: errorDetails(err) })
    }
    onProgress(i + 1, paths.length, filePath)
  }
  if (result.cancelled) return result // the job runner logs the cancel
  const summary = `Ignored tags removed from ${result.changed} file(s)${result.failed ? `, ${result.failed} failed` : ''}`
  if (result.failed) log.warn('tags', summary, { details: { ...result } })
  else log.info('tags', summary, { details: { ...result } })
  return result
}
