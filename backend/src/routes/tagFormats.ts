// The tag format fix (pipeline/convertTagFormats.ts): which files don't match
// the preference, a preview of what converting them would do, and the
// conversion itself, as a job, only once the user confirmed the preview.
import type { FastifyPluginAsync } from 'fastify'
import { planTagFormats, convertTagFormats, SKIPPED, type ConvertContext, type FilePlan } from '../pipeline/convertTagFormats.js'
import { normalizeTagFormats, type TagFormatPrefs } from '../tagFormats.js'
import { currentKeyTables } from '../drivers/keyTables.js'
import { getAllTracks, getTrackByPath } from '../db.js'
import { healthPolicy, storedTrackHealth } from '../pipeline/health.js'
import { TAG_FORMATS } from '../pipeline/integrityChecks.js'
import { loadHealthIgnores } from '../healthIgnores.js'
import { startJob } from '../jobs.js'
import { isCancelled, throwIfCancelled } from '../cancel.js'
import { conflictReply } from './sse.js'
import { object, pathList } from './schemas.js'
import type { CoreDeps, TagIoDeps } from './types.js'
import type { Config } from '../config.js'

export type TagFormatsRouteDeps = CoreDeps & Pick<TagIoDeps, 'driverFor' | 'rescanFile'>

const conflictSchema = { type: 'string', enum: ['preferred', 'other'] } as const

export const tagFormatsRoutes: FastifyPluginAsync<TagFormatsRouteDeps> = async (app, deps) => {
  const context = (config: Config, filePath: string, conflict?: TagFormatPrefs['conflict'], allowLoss = false, fingerprint?: string): ConvertContext => ({
    allowLoss,
    ...(fingerprint ? { fingerprint } : {}),
    prefs: { ...normalizeTagFormats(config.tagFormats), ...(conflict ? { conflict } : {}) },
    keys: currentKeyTables(),
    driver: deps.driverFor(filePath),
    bins: config.bins,
  })

  // The library's tracks that fail the tag format check: the batch fix
  app.get('/api/library/tag-formats/candidates', async () => {
    const config = await deps.config()
    const policy = healthPolicy(config)
    const ignores = loadHealthIgnores(deps.db())
    const paths = getAllTracks(deps.db())
      .filter(row => storedTrackHealth(row, policy, ignores.tracks.get(row.path)).issues.some(i => i.key === TAG_FORMATS))
      .map(row => row.path)
    return { paths, prefs: policy.tagFormats }
  })

  // What converting these files would do: per file, the blocks removed, the
  // fields moved and the conflicts. Reads only.
  app.post<{ Body: { paths: string[]; conflict?: TagFormatPrefs['conflict']; allowLoss?: boolean } }>('/api/library/tag-formats/preview', {
    schema: { body: object({ paths: pathList, conflict: conflictSchema, allowLoss: { type: 'boolean' } }, ['paths']) },
  }, async req => {
    await deps.guardPaths(req.body.paths)
    const config = await deps.config()
    const files: FilePlan[] = []
    for (const p of new Set(req.body.paths)) {
      try {
        const plan = await planTagFormats(p, context(config, p, req.body.conflict, req.body.allowLoss))
        if (plan.reasons.length || plan.problem) files.push(plan)
      } catch (err) {
        files.push({ path: p, container: 'flac', reasons: [], remove: [], fields: [], pictures: [], id3v1Losses: [], lossy: [], notMoved: [], problem: (err as Error).message, fingerprint: '' })
      }
    }
    return { prefs: { ...normalizeTagFormats(config.tagFormats), ...(req.body.conflict ? { conflict: req.body.conflict } : {}) }, files }
  })

  // Converts the files, once the user confirmed the preview. A job: 202 at
  // once; { converted, unchanged, skipped, failed, rescanFailed } is its
  // result. A file that changed since it was scanned is refused, as is one
  // whose plan (file, settings, what converting does) differs from the
  // preview's: fingerprints holds the preview's fingerprint of each file.
  // allowLoss: also convert files whose data with no place in the main
  // format would be lost (the preview lists it); off, they are skipped.
  app.post<{ Body: { paths: string[]; conflict?: TagFormatPrefs['conflict']; allowLoss?: boolean; fingerprints: Record<string, string>; confirmed: true } }>('/api/library/tag-formats', {
    schema: {
      body: object({
        paths: pathList, conflict: conflictSchema, allowLoss: { type: 'boolean' }, confirmed: { type: 'boolean', const: true },
        fingerprints: { type: 'object', additionalProperties: { type: 'string', pattern: '^[0-9a-f]{64}$' } },
      }, ['paths', 'confirmed', 'fingerprints']),
    },
  }, async (req, reply) => {
    await deps.guardPaths(req.body.paths)
    const missing = req.body.paths.filter(p => !req.body.fingerprints[p])
    if (missing.length) return reply.code(400).send({ error: `Preview ${missing.length === 1 ? 'this file' : 'these files'} first: ${missing.slice(0, 3).join(', ')}` })
    const config = await deps.config()
    const paths = [...new Set(req.body.paths)]
    try {
      const { job } = startJob({
        kind: 'tag-formats', label: `Convert tag formats of ${paths.length} file${paths.length === 1 ? '' : 's'}`, unit: 'files', paths, access: 'write',
      }, async job => {
        const result = {
          converted: [] as string[], unchanged: 0,
          skipped: [] as Array<{ path: string; reason: string; items: string[] }>,
          failed: [] as Array<{ path: string; error: string }>,
          rescanFailed: [] as Array<{ path: string; error: string }>,
        }
        job.progress(0, paths.length)
        for (const [i, p] of paths.entries()) {
          throwIfCancelled(job.signal)
          try {
            const row = getTrackByPath(deps.db(), p)
            if (!row || row.file_size == null || row.file_mtime == null) throw new Error('Not in the library index: rescan first')
            const plan = await convertTagFormats(p, { size: row.file_size, mtime: row.file_mtime }, context(config, p, req.body.conflict, req.body.allowLoss, req.body.fingerprints[p]))
            if (plan.skipped) {
              result.skipped.push({ path: p, reason: plan.skipped, items: plan.skipped === SKIPPED ? plan.notMoved : [] })
              deps.log.info('library', `Tag formats not converted: ${plan.skipped}: ${plan.notMoved.join(', ')}`, { path: p })
            } else if (plan.reasons.length) {
              result.converted.push(p)
              deps.log.info('library', `Tag formats converted: ${plan.reasons.join('; ')}`, { path: p, details: { removed: plan.remove, fields: plan.fields.length, pictures: plan.pictures.length, lost: plan.notMoved } })
            } else result.unchanged++
          } catch (err) {
            if (isCancelled(err)) throw err
            result.failed.push({ path: p, error: (err as Error).message })
            deps.log.error('library', `Tag formats not converted: ${(err as Error).message}`, { path: p })
          }
          // The file is converted (or left alone) whatever the rescan does: a
          // failed rescan is a warning, the index catches up at the next scan
          try {
            await deps.rescanFile(p)
          } catch (err) {
            if (isCancelled(err)) throw err
            result.rescanFailed.push({ path: p, error: (err as Error).message })
            deps.log.warn('library', `Rescan after the tag format fix failed: ${(err as Error).message}`, { path: p })
          }
          job.progress(i + 1)
          job.report(result)
        }
        // job.warn keeps the last message only: one message for all
        const warnings = [
          result.skipped.length && `${result.skipped.length} file${result.skipped.length === 1 ? '' : 's'} skipped`,
          result.failed.length && `${result.failed.length} file${result.failed.length === 1 ? '' : 's'} not converted: ${result.failed[0].error}`,
          result.rescanFailed.length && `${result.rescanFailed.length} file${result.rescanFailed.length === 1 ? '' : 's'} not rescanned: rescan the library`,
        ].filter(Boolean)
        if (warnings.length) job.warn(warnings.join('; '))
        return result
      })
      reply.code(202)
      return { jobId: job.id, job }
    } catch (err) {
      return conflictReply(err, reply)
    }
  })
}
