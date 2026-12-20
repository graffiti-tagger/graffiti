// AcoustID submit: fingerprint the files, submit them to AcoustID, store
// the submission IDs in the database queue, and answer at once. The queue is
// checked in the background (acoustidQueue.ts), which writes acoustid_id tags
// once AcoustID has imported the submissions. AcoustID is asked first which
// recordings it already has fingerprints for, so those need no submission.
import type { FastifyPluginAsync } from 'fastify'
import { getTagsJsonByPaths, insertPendingSubmissions, hasPathInQueue } from '../db.js'
import type { AcoustIDSubmission, batchSubmitAcoustID } from '../pipeline/acoustid.js'
import { errorDetails } from '../eventLog.js'
import { HttpError } from '../httpError.js'
import type { CoreDeps, TagIoDeps } from './types.js'
import { object, pathList, MAX_PATHS, MAX_PATH_LENGTH } from './schemas.js'

export interface AcoustIDRouteDeps extends CoreDeps, Pick<TagIoDeps, 'updateTags' | 'rescanFile'> {
  fingerprint: (filePath: string) => Promise<{ fingerprint: string; duration: number }>
  /** AcoustID IDs AcoustID already has for these recording IDs (recording ID → AcoustID ID). */
  acoustidByRecording: (recordingIds: string[]) => Promise<Map<string, string>>
  acoustidSubmit: (submissions: AcoustIDSubmission[], userKey: string) => ReturnType<typeof batchSubmitAcoustID>
}

const submitBody = object({
  paths: pathList,
  // path → the file's MusicBrainz recording ID
  recordingIds: {
    type: 'object',
    maxProperties: MAX_PATHS,
    propertyNames: { maxLength: MAX_PATH_LENGTH },
    additionalProperties: { type: 'string', maxLength: 100 },
  },
}, ['paths'])

export const acoustidRoutes: FastifyPluginAsync<AcoustIDRouteDeps> = async (app, deps) => {
  app.post<{ Body: { paths: string[]; recordingIds?: Record<string, string> } }>('/api/library/acoustid-submit', {
    schema: { body: submitBody },
  }, async (req, reply) => {
    const { paths: filePaths, recordingIds } = req.body
    await deps.guardPaths(filePaths)
    const db = deps.db()

    try {
      const config = await deps.config()
      const userKey = config.musicbrainz?.acoustidUserKey ?? ''
      if (!userKey) { reply.code(400); return { error: 'No AcoustID user key configured in Settings' } }

      let acoustidTagsWritten = 0
      // Skip paths that already have a pending submission to avoid duplicate submissions
      const pendingPaths = new Set(filePaths.filter(p => !hasPathInQueue(db, p)))

      // Step 1: if AcoustID already has fingerprints for these recordings,
      // write their acoustid_id at once without submitting anything.
      const mbidPaths = [...pendingPaths].filter(p => recordingIds?.[p])
      if (mbidPaths.length > 0) {
        deps.log.debug('acoustid', `Checking AcoustID for ${mbidPaths.length} known recording(s)`)
        const mbidToPath = new Map(mbidPaths.map(p => [recordingIds![p], p]))
        const existing = await deps.acoustidByRecording([...mbidToPath.keys()])
        for (const [mbid, acoustidId] of existing) {
          const filePath = mbidToPath.get(mbid)!
          try {
            await deps.updateTags(filePath, { acoustid_id: acoustidId }, { source: 'acoustid', reason: 'AcoustID ID written' })
            await deps.rescanFile(filePath)
            acoustidTagsWritten++
            pendingPaths.delete(filePath)
          } catch (err) {
            deps.log.warn('acoustid', `Could not write the AcoustID tag: ${(err as Error).message}`, { path: filePath, details: errorDetails(err) })
          }
        }
        deps.log.debug('acoustid', `AcoustID already knew ${existing.size} recording(s); ${pendingPaths.size} left to submit`)
      }

      if (pendingPaths.size === 0) {
        return { ok: true, submitted: 0, acoustidTagsWritten }
      }

      // Step 2: fingerprint and submit the rest in one batch
      const toSubmit = [...pendingPaths]
      const tagsByPath = new Map([...getTagsJsonByPaths(db, toSubmit)].map(([p, json]) => [p, JSON.parse(json || '{}') as Record<string, string>]))

      const batchInputs: Array<{ filePath: string; submission: AcoustIDSubmission }> = []
      for (const filePath of toSubmit) {
        const fp = await deps.fingerprint(filePath)
        const tags = tagsByPath.get(filePath) ?? {}
        const normalise = (v: unknown) => (Array.isArray(v) ? v[0] : v) as string | undefined
        batchInputs.push({
          filePath,
          submission: {
            fingerprint:  fp.fingerprint,
            duration:     fp.duration,
            recordingId:  recordingIds?.[filePath],
            trackTitle:   normalise(tags.title),
            artist:       normalise(tags.artist),
            album:        normalise(tags.album),
            albumArtist:  normalise(tags.albumartist),
            year:         normalise(tags.date)?.slice(0, 4),
            trackNo:      normalise(tags.tracknumber) ? parseInt(normalise(tags.tracknumber)!) : undefined,
            discNo:       normalise(tags.discnumber)  ? parseInt(normalise(tags.discnumber)!)  : undefined,
          },
        })
      }

      const results = await deps.acoustidSubmit(batchInputs.map(b => b.submission), userKey)

      // Store submissions in the queue; the background check writes the tags
      const queueItems = results
        .filter(r => batchInputs[r.index])
        .map(r => ({ submissionId: r.id, path: batchInputs[r.index].filePath }))
      insertPendingSubmissions(db, queueItems)

      deps.log.info('acoustid', `Submitted ${queueItems.length} fingerprint(s) to AcoustID`, { details: { submissions: queueItems.map(s => s.submissionId) } })

      return { ok: true, submitted: queueItems.length, acoustidTagsWritten }
    } catch (err: unknown) {
      throw HttpError.wrap(err, 'acoustid', { message: 'AcoustID submission failed' })
    }
  })
}
