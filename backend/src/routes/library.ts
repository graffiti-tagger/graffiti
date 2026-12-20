// The library index: tracks, stats, tree and unhealthy albums; scan and rebuild;
// health; tag audit; path review (organize); and deleting files.
import type { FastifyPluginAsync } from 'fastify'
import path from 'path'
import { configReadError, type Config } from '../config.js'
import { getAllTracks, getLibraryTree, getUnhealthyAlbums, getTrackByPath, queryTracks, getLibraryStats, getUnhealthyAlbumTracks, getTrackAlbums } from '../db.js'
import { deleteLibraryFiles } from '../libraryDelete.js'
import { auditTags } from '../pipeline/tagAudit.js'
import { organizeLibrary, reviewLibraryPaths } from '../pipeline/organizeLibrary.js'
import { computeHealth } from '../pipeline/health.js'
import { latestJob, getJob } from '../jobs.js'
import type { startScan } from '../jobKinds.js'
import type { CoreDeps } from './types.js'
import { conflictReply, isRunning } from './sse.js'
import { noBodyIsEmpty, object, digits, optionalPathList, pathList, pathString, MAX_PATHS } from './schemas.js'

export interface LibraryRouteDeps extends CoreDeps {
  startScan: typeof startScan
}

const NO_LIBRARY = 'Library path not configured — check Settings > Folders'
/** Query string JSON (filters) and lists (empty) stay well under a URL's length. */
const queryText = { type: 'string', maxLength: 16_384 } as const

const tracksQuery = object({
  limit: digits,
  offset: digits,
  sortKey: { type: 'string', maxLength: 256 },
  sortDir: { type: 'string', enum: ['asc', 'desc'] },
  filters: queryText,
  exact: queryText,
  empty: queryText,
})

const movesBody = object({
  moves: {
    type: 'array',
    minItems: 1,
    maxItems: MAX_PATHS,
    items: object({ path: pathString, destination: pathString }, ['path', 'destination']),
  },
}, ['moves'])

/** A JSON object of strings from a query string value; anything else is no filter. */
function parseMap(raw?: string): Record<string, string> {
  if (!raw) return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    return Object.fromEntries(Object.entries(parsed).map(([k, v]) => [k, String(v ?? '')]))
  } catch { return {} }
}

export const libraryRoutes: FastifyPluginAsync<LibraryRouteDeps> = async (app, deps) => {
  // When config.json could not be read, the config getter returns defaults
  // (such as ~/Music). Scan, rebuild and organize only use the library
  // folder, and must not run on it when it is a built-in default
  // (GT_LIBRARY_PATH unset).
  function refuseOnConfigReadError(config: Config, action: string): string | null {
    const readError = configReadError(config)
    if (readError) deps.log.error(action === 'Organize' ? 'organize' : 'scan', `${action} refused: settings could not be read`, { details: { error: readError } })
    return readError
  }

  // The latest rebuild, in the shape this endpoint has always had, plus the job's id and status
  app.get('/api/library/rebuild/status', async () => {
    const job = latestJob('rebuild')
    if (!job) return { running: false, result: null }
    const result = job.status === 'failed' ? { error: job.error }
      : job.status === 'cancelled' ? { cancelled: true, done: job.done, total: job.total }
        : job.result ?? null
    return { running: isRunning(job), result, jobId: job.id, status: job.status }
  })

  app.post('/api/library/rebuild', async (_req, reply) => {
    const config = await deps.config()
    if (!config.libraryPath) { reply.code(400); return { error: NO_LIBRARY } }
    const readError = refuseOnConfigReadError(config, 'Rebuild')
    if (readError) { reply.code(500); return { error: readError } }
    try {
      const { job } = deps.startScan(true, config)
      reply.code(202)
      return { running: true, jobId: job.id }
    } catch (err) {
      return conflictReply(err, reply)
    }
  })

  // Answers when the scan has finished; GET /api/jobs shows it meanwhile, for cancelling
  app.post('/api/library/scan', async (_req, reply) => {
    const config = await deps.config()
    if (!config.libraryPath) { reply.code(400); return { error: NO_LIBRARY } }
    const readError = refuseOnConfigReadError(config, 'Scan')
    if (readError) { reply.code(500); return { error: readError } }
    let started
    try {
      started = deps.startScan(false, config)
    } catch (err) {
      return conflictReply(err, reply)
    }
    await started.done
    const job = getJob(started.job.id)!
    if (job.status === 'cancelled') { reply.code(409); return { error: `Scan cancelled after ${job.done} of ${job.total} files`, cancelled: true, job } }
    if (job.status === 'failed') { reply.code(500); return { error: job.error } }
    return job.result
  })

  app.get<{ Querystring: {
    limit?: string; offset?: string
    sortKey?: string; sortDir?: 'asc' | 'desc'
    filters?: string; exact?: string; empty?: string
  } }>('/api/library/tracks', { schema: { querystring: tracksQuery } }, async req => {
    const config = await deps.config()
    // Pagination is opt-in: when `limit` is omitted, return all (filtered) tracks
    const limit = req.query.limit ? Math.min(Number(req.query.limit), 1000) : null
    const offset = Number(req.query.offset ?? '0')
    const filters = parseMap(req.query.filters)
    const exact = parseMap(req.query.exact)
    const emptyOnly = req.query.empty
      ? req.query.empty.split(',').map(s => s.trim()).filter(Boolean)
      : []
    const sortKey = req.query.sortKey || undefined
    const sortDir = req.query.sortDir ?? 'asc'
    // Filter/sort across the full library so totals and page counts match the
    // filtered result set rather than a single page.
    const { rows, total } = queryTracks(deps.db(), { filters, exact, emptyOnly, sortKey, sortDir, limit, offset })
    return { libraryPath: config.libraryPath, tracks: rows, total, limit, offset }
  })

  app.get('/api/library/tree', async () => getLibraryTree(deps.db()))

  // What the Dashboard shows, summed up in SQL
  app.get('/api/library/stats', async () => {
    const config = await deps.config()
    return getLibraryStats(deps.db(), config.libraryPath)
  })

  // Only the unhealthy rollup exists; the UI never asks for a full album list.
  // paths=1 adds each album's tracks, in library order.
  app.get<{ Querystring: { unhealthy: '1'; paths?: '1' } }>('/api/library/albums', {
    schema: { querystring: object({ unhealthy: { type: 'string', const: '1' }, paths: { type: 'string', const: '1' } }, ['unhealthy']) },
  }, async req => {
    const rows = getUnhealthyAlbums(deps.db())
    if (!req.query.paths) return { albums: rows, total: rows.length }
    const paths = new Map<string, string[]>()
    for (const t of getUnhealthyAlbumTracks(deps.db())) {
      const key = `${t.albumartist}\u0000${t.album}`
      paths.set(key, [...(paths.get(key) ?? []), t.path])
    }
    const albums = rows.map(a => ({ ...a, paths: paths.get(`${a.albumartist}\u0000${a.album}`) ?? [] }))
    return { albums, total: albums.length }
  })

  // The tracks of every unhealthy album, in library order (for "Fix all" and refetch)
  app.get('/api/library/albums/paths', {
    schema: { querystring: object({ unhealthy: { type: 'string', const: '1' } }, ['unhealthy']) },
  }, async () => ({ paths: getUnhealthyAlbumTracks(deps.db()).map(t => t.path) }))

  // The album and release of each track (resuming a batch refetch)
  app.post<{ Body: { paths: string[] } }>('/api/library/track-albums', {
    schema: { body: object({ paths: pathList }, ['paths']) },
  }, async req => ({ tracks: getTrackAlbums(deps.db(), req.body.paths) }))

  app.get('/api/library/path-review', async (_req, reply) => {
    const config = await deps.config()
    const readError = configReadError(config)
    if (readError) { reply.code(500); return { error: readError } }
    const results = reviewLibraryPaths(config)
    // The dialog shows paths relative to the library root
    return { results, libraryPath: path.resolve(config.libraryPath) }
  })

  app.post<{ Body: { moves: Array<{ path: string; destination: string }> } }>('/api/library/path-review', {
    schema: { body: movesBody },
  }, async (req, reply) => {
    const { moves } = req.body
    if (new Set(moves.map(m => m.path)).size !== moves.length) {
      reply.code(400); return { error: 'moves must contain unique paths and reviewed destinations' }
    }
    await deps.guardPaths(moves.flatMap(m => [m.path, m.destination]))
    const config = await deps.config()
    const readError = refuseOnConfigReadError(config, 'Organize')
    if (readError) { reply.code(500); return { error: readError } }
    const { results, folders } = await organizeLibrary(moves, config, deps.db())
    for (const r of results) {
      if (r.error) deps.log.error('organize', `Not renamed: ${r.error}`, { path: r.path, details: { destination: moves.find(m => m.path === r.path)?.destination } })
      else deps.log.info('organize', 'Renamed', { path: r.destination ?? r.path, details: { from: r.path } })
    }
    for (const f of folders) {
      if (f.moved.length) deps.log.info('organize', `Moved ${f.moved.length} other files with the album`, { path: f.destination, details: { from: f.folder, files: f.moved } })
      if (f.left.length) deps.log.warn('organize', `Left ${f.left.length} other files in the old folder`, { path: f.folder, details: { files: f.left } })
      if (f.removed) deps.log.info('organize', 'Removed the emptied folder', { path: f.folder })
    }
    return { results, folders }
  })

  // Compare the database snapshot with the tags on disk; repair is explicit.
  app.post<{ Body: { paths?: string[]; repair?: boolean } }>('/api/library/audit-tags', {
    preValidation: noBodyIsEmpty,
    schema: { body: object({ paths: optionalPathList, repair: { type: 'boolean' } }) },
  }, async (req, reply) => {
    const { paths, repair = false } = req.body
    if (repair && !paths?.length) {
      reply.code(400); return { error: 'paths required for repair' }
    }
    if (paths) await deps.guardPaths(paths)
    return { results: await auditTags(paths ? [...new Set(paths)] : undefined, repair) }
  })

  // Recompute health scores for all library tracks from stored tags_json + has_cover_art
  app.post('/api/library/recompute-health', async () => {
    const config = await deps.config()
    const ts = config.tagSettings ?? {}
    const db = deps.db()
    const rows = getAllTracks(db)
    const stmt = db.prepare('UPDATE tracks SET health_score = ? WHERE path = ?')
    const update = db.transaction(() => {
      let updated = 0
      for (const row of rows) {
        const score = computeHealth(row.tags_json, row.has_cover_art === 1, ts)
        stmt.run(score, row.path)
        updated++
      }
      return updated
    })
    const updated = update()
    deps.log.info('library', `Health recomputed for ${updated} track(s)`)
    return { updated }
  })

  // Health breakdown: per-mandatory-tag missing counts for a set of paths
  // (read from the index only, so not confined to the library folder)
  app.post<{ Body: { paths: string[] } }>('/api/library/health-issues', {
    schema: { body: object({ paths: optionalPathList }, ['paths']) },
  }, async req => {
    const { paths } = req.body
    const config = await deps.config()
    const ts = config.tagSettings ?? {}
    const mandatory = Object.entries(ts)
      .filter(([, v]) => v === 'mandatory')
      .map(([k]) => k)
    if (mandatory.length === 0) return { issues: [], total: 0 }

    const db = deps.db()
    const counts: Record<string, { missing: number; total: number }> = {}
    for (const key of mandatory) counts[key] = { missing: 0, total: 0 }

    let processed = 0
    for (const filePath of paths) {
      const row = getTrackByPath(db, filePath)
      if (!row) continue
      processed++
      const tags: Record<string, unknown> = JSON.parse(row.tags_json || '{}')
      for (const key of mandatory) {
        counts[key].total++
        if (key === 'cover_art') {
          if (row.has_cover_art !== 1) counts[key].missing++
        } else {
          const val = tags[key] ?? tags[key.toUpperCase()]
          if (!val || val === '') counts[key].missing++
        }
      }
    }

    const issues = Object.entries(counts)
      .filter(([, v]) => v.missing > 0)
      .map(([key, v]) => ({ key, missing: v.missing, total: v.total }))
      .sort((a, b) => b.missing - a.missing)

    return { issues, total: processed }
  })

  // Only files inside the library are deleted; deleteLibraryFiles refuses the rest
  app.post<{ Body: { paths: string[] } }>('/api/library/delete', {
    schema: { body: object({ paths: pathList }, ['paths']) },
  }, async (req, reply) => {
    const { paths: filePaths } = req.body
    const config = await deps.config()
    const { deleted, errors } = await deleteLibraryFiles(filePaths, config, deps.db())
    if (deleted.length) deps.log.info('library', `Deleted ${deleted.length} file(s)`, { details: { files: deleted } })
    for (const e of errors) {
      if (e.refused) deps.log.warn('security', `Refused delete: ${e.error}`, { path: e.path })
      else deps.log.error('library', `Not deleted: ${e.error}`, { path: e.path })
    }

    if (errors.length > 0 && deleted.length === 0) {
      reply.code(errors.every(e => e.refused) ? 403 : 500)
      return { error: errors[0].error, errors }
    }
    return { deleted, errors }
  })
}
