// The library index: tracks, stats, tree and unhealthy albums; scan and rebuild;
// health; tag audit; path review (organize); and deleting files.
import type { FastifyPluginAsync } from 'fastify'
import path from 'path'
import { configReadError, type Config } from '../config.js'
import { getAllTracks, getUnhealthyAlbums, getTrackByPath, queryTracks, libraryValues, getLibraryStats, getUnhealthyAlbumTracks, getTrackAlbums, getHealthSummary, getHealthIssueAlbums, CONDITION_OPS, type TrackCondition } from '../db.js'
import { deleteLibraryFiles } from '../libraryDelete.js'
import { libraryArtists, artistAlbums, albumTracks, artistFiles, searchTree } from '../libraryTree.js'
import { auditTags } from '../pipeline/tagAudit.js'
import { organizeLibrary, reviewLibraryPaths } from '../pipeline/organizeLibrary.js'
import { ALBUM_GAIN_DIFFERS, albumGainOf, albumHealth, albumIdentity, healthCheckDefinitions, issueLabel, healthIssues, healthPolicy, storedTrackHealth } from '../pipeline/health.js'
import { albumGainExplanation } from '../pipeline/replaygain.js'
import { fixGroups, issueActions, issueFix, issueHint } from '../pipeline/healthFixes.js'
import { decodeAdvice, decodeIssueHint, mayBeTagBlocks } from '../pipeline/decodeErrors.js'
import { flacEndTags } from '../pipeline/flacStructure.js'
import { duplicateDetails, resolveDuplicates, ResolveRefused } from '../pipeline/resolveDuplicates.js'
import { fileIdentifiers } from '../pipeline/process.js'
import { latestJob, startJob } from '../jobs.js'
import { refreshFolderCovers } from '../scanner.js'
import type { startScan } from '../jobKinds.js'
import type { CoreDeps } from './types.js'
import { conflictReply, isRunning } from './sse.js'
import { noBodyIsEmpty, object, digits, optionalPathList, pathList, pathString, requiredString, MAX_PATHS } from './schemas.js'
import { ignoreIssue, ignoreNotes, isAlbumCheck, unignoreIssue } from '../pipeline/ignoreIssues.js'
import { moveSurplus } from '../pipeline/surplusTracks.js'
import { planSplit, splitReleases, type FolderFileMove, type FolderFiles, type SplitMove } from '../pipeline/splitReleases.js'
import { mixedFolders } from '../pipeline/releaseTracks.js'
import { loadHealthIgnores } from '../healthIgnores.js'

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
  where: queryText,
  search: { type: 'string', maxLength: 1024 },
})

const valuesQuery = object({
  key: { type: 'string', minLength: 1, maxLength: 256 },
  q: { type: 'string', maxLength: 1024 },
  limit: digits,
}, ['key'])

/** An artist or album name, as the tree lists it. */
const treeName = { type: 'string', minLength: 1, maxLength: 4096 } as const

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

/** The Grid's conditions (a JSON list) from a query string value, or an error message. */
export function parseConditions(raw?: string): TrackCondition[] | string {
  if (!raw) return []
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch { parsed = null }
  if (!Array.isArray(parsed)) return 'where must be a JSON list of conditions'
  const out: TrackCondition[] = []
  for (const c of parsed) {
    if (!c || typeof c !== 'object') return 'where must be a JSON list of conditions'
    const { key, op, value } = c as Record<string, unknown>
    if (!CONDITION_OPS.includes(op as TrackCondition['op'])) return `unknown match "${String(op)}"`
    if (op !== 'unhealthy' && (typeof key !== 'string' || key === '')) return `the "${String(op)}" match needs a tag`
    out.push({ key: typeof key === 'string' ? key : '', op: op as TrackCondition['op'], value: value == null ? '' : String(value) })
  }
  return out
}

/** albumGainExplanation for the albums of these rows (as Health groups them) whose album gain differs, joined. */
function albumGainWhy(rows: Array<{ path: string; tags_json: string; album_gain?: string | null; albumartist?: string | null; artist?: string | null; album?: string | null }>): { detail: string; fix: string } | null {
  const albums = new Map<string, typeof rows>()
  for (const r of rows) albums.set(albumIdentity(r), [...(albums.get(albumIdentity(r)) ?? []), r])
  const found = [...albums.values()]
    .filter(tracks => tracks.every(t => t.album))
    .flatMap(tracks => albumGainExplanation(tracks.map(t => ({ path: t.path, tags_json: t.tags_json, album_gain: t.album_gain !== undefined ? t.album_gain : albumGainOf(JSON.parse(t.tags_json || '{}')) }))) ?? [])
  if (!found.length) return null
  return { detail: found.map(f => f.detail).join(' '), fix: [...new Set(found.map(f => f.fix))].join(' ') }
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

  // A scan job: answers 202 at once; the counts are the job's result
  app.post('/api/library/scan', async (_req, reply) => {
    const config = await deps.config()
    if (!config.libraryPath) { reply.code(400); return { error: NO_LIBRARY } }
    const readError = refuseOnConfigReadError(config, 'Scan')
    if (readError) { reply.code(500); return { error: readError } }
    try {
      const { job } = deps.startScan(false, config)
      reply.code(202)
      return { jobId: job.id, job }
    } catch (err) {
      return conflictReply(err, reply)
    }
  })

  app.get<{ Querystring: {
    limit?: string; offset?: string
    sortKey?: string; sortDir?: 'asc' | 'desc'
    filters?: string; exact?: string; empty?: string; where?: string; search?: string
  } }>('/api/library/tracks', { schema: { querystring: tracksQuery } }, async (req, reply) => {
    const conditions = parseConditions(req.query.where)
    if (typeof conditions === 'string') { reply.code(400); return { error: conditions } }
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
    const { rows, total } = queryTracks(deps.db(), { conditions, policy: healthPolicy(config), search: req.query.search, filters, exact, emptyOnly, sortKey, sortDir, limit, offset })
    return { libraryPath: config.libraryPath, tracks: rows, total, limit, offset }
  })

  // A tag's values in the library with their track counts (Grid filter panel and cell suggestions)
  app.get<{ Querystring: { key: string; q?: string; limit?: string } }>('/api/library/values', {
    schema: { querystring: valuesQuery },
  }, async req => ({
    values: libraryValues(deps.db(), { key: req.query.key, q: req.query.q, limit: req.query.limit ? Number(req.query.limit) : undefined }),
  }))

  // The Library page's tree, a level at a time (see libraryTree.ts)
  app.get('/api/library/tree', async () => libraryArtists(deps.db(), healthPolicy(await deps.config())))

  app.get<{ Querystring: { artist: string } }>('/api/library/tree/albums', {
    schema: { querystring: object({ artist: treeName }, ['artist']) },
  }, async (req, reply) => {
    const albums = artistAlbums(deps.db(), req.query.artist, healthPolicy(await deps.config()))
    if (!albums) { reply.code(404); return { error: 'No such artist' } }
    return { artist: req.query.artist, albums }
  })

  app.get<{ Querystring: { artist: string; album: string } }>('/api/library/tree/tracks', {
    schema: { querystring: object({ artist: treeName, album: treeName }, ['artist', 'album']) },
  }, async (req, reply) => {
    const tracks = albumTracks(deps.db(), req.query.artist, req.query.album)
    if (!tracks) { reply.code(404); return { error: 'No such album' } }
    return { artist: req.query.artist, album: req.query.album, tracks }
  })

  // Every file of an artist (editing or deleting the artist)
  app.get<{ Querystring: { artist: string } }>('/api/library/tree/paths', {
    schema: { querystring: object({ artist: treeName }, ['artist']) },
  }, async req => {
    const files = artistFiles(deps.db(), req.query.artist)
    return { paths: files.map(f => f.path), files }
  })

  app.get<{ Querystring: { q: string } }>('/api/library/tree/search', {
    schema: { querystring: object({ q: { type: 'string', maxLength: 1000 } }, ['q']) },
  }, async req => searchTree(deps.db(), req.query.q, undefined, healthPolicy(await deps.config())) ?? { artists: [], openArtists: [], openAlbums: [], matches: 0, capped: false })

  // What the Dashboard shows, summed up in SQL
  app.get('/api/library/stats', async () => {
    const config = await deps.config()
    return getLibraryStats(deps.db(), config.libraryPath, healthPolicy(config))
  })

  // The headline health numbers: share of tracks passing every check, and
  // albums with issues (the Health badge). issues=1 adds the albums per issue.
  app.get<{ Querystring: { issues?: '1' } }>('/api/library/health-summary', {
    schema: { querystring: object({ issues: { type: 'string', const: '1' } }) },
  }, async req => {
    const policy = healthPolicy(await deps.config())
    const summary = getHealthSummary(deps.db(), policy)
    return req.query.issues ? { ...summary, issues: getHealthIssueAlbums(deps.db(), policy) } : summary
  })

  // The checks the health policy can turn on: art types, integrity and album checks
  app.get('/api/library/health-checks', async () => healthCheckDefinitions())

  // Only the unhealthy rollup exists; the UI never asks for a full album list.
  // paths=1 adds each album's tracks, in library order. ignored=1 adds the
  // albums with ignored issues (an album whose issues are all ignored passes).
  app.get<{ Querystring: { unhealthy: '1'; paths?: '1'; ignored?: '1' } }>('/api/library/albums', {
    schema: { querystring: object({ unhealthy: { type: 'string', const: '1' }, paths: { type: 'string', const: '1' }, ignored: { type: 'string', const: '1' } }, ['unhealthy']) },
  }, async req => {
    const policy = healthPolicy(await deps.config())
    const withIgnored = req.query.ignored === '1'
    const rows = getUnhealthyAlbums(deps.db(), policy, withIgnored)
    if (!req.query.paths) return { albums: rows, total: rows.length }
    const paths = new Map<string, string[]>()
    for (const t of getUnhealthyAlbumTracks(deps.db(), policy, withIgnored)) {
      const key = `${t.albumartist}\u0000${t.album}`
      paths.set(key, [...(paths.get(key) ?? []), t.path])
    }
    const albums = rows.map(a => ({ ...a, paths: paths.get(`${a.albumartist}\u0000${a.album}`) ?? [] }))
    return { albums, total: albums.length }
  })

  // The tracks of every unhealthy album, in library order (for "Fix all" and refetch)
  app.get('/api/library/albums/paths', {
    schema: { querystring: object({ unhealthy: { type: 'string', const: '1' } }, ['unhealthy']) },
  }, async () => ({ paths: getUnhealthyAlbumTracks(deps.db(), healthPolicy(await deps.config())).map(t => t.path) }))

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
    // A job: 202 at once; { results, folders } is the job's result. Moves
    // stop between files on cancel.
    const plural = moves.length === 1 ? '' : 's'
    try {
      const { job } = startJob({
        kind: 'organize', label: `Organize ${moves.length} file${plural}`, unit: 'files',
        paths: moves.flatMap(m => [m.path, path.dirname(m.destination)]),
      }, async job => {
        job.progress(0, moves.length)
        const { results, folders } = await organizeLibrary(moves, config, deps.db(), done => job.progress(done))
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
      reply.code(202)
      return { jobId: job.id, job }
    } catch (err) {
      return conflictReply(err, reply)
    }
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
    const config = await deps.config()
    const list = paths ? [...new Set(paths)] : undefined
    // A job: 202 at once; { results } is the job's result. Reading only,
    // unless it repairs; stops between files on cancel.
    const count = list?.length
    const label = repair ? `Repair tags (${count} file${count === 1 ? '' : 's'})` : list ? `Tag audit (${count} file${count === 1 ? '' : 's'})` : 'Tag audit'
    try {
      const { job } = startJob({
        kind: 'audit', label, unit: 'files', access: repair ? 'write' : 'read',
        paths: list ?? (config.libraryPath ? [config.libraryPath] : []),
      }, async job => ({ results: await auditTags(list, repair, (done, total) => job.progress(done, total)) }))
      reply.code(202)
      return { jobId: job.id, job }
    } catch (err) {
      return conflictReply(err, reply)
    }
  })

  // Recompute health scores for all library tracks from what is stored
  // (tags_json, picture_types, duration), after the health policy changes.
  // Files are not read: a scan reads them.
  app.post('/api/library/recompute-health', async () => {
    const config = await deps.config()
    const ts = healthPolicy(config)
    const db = deps.db()
    // Folders whose cover images have not been looked at (rows from before
    // that was stored) are read now, so the folder cover option takes effect
    if (ts.folderCover) {
      const unread = db.prepare('SELECT path FROM tracks WHERE has_folder_cover IS NULL').all() as Array<{ path: string }>
      for (const dir of new Set(unread.map(r => path.dirname(r.path)))) await refreshFolderCovers(dir, ts)
    }
    const rows = getAllTracks(db)
    const stmt = db.prepare('UPDATE tracks SET health_score = ? WHERE path = ?')
    const update = db.transaction(() => {
      const ignores = loadHealthIgnores(db)
      for (const row of rows) stmt.run(storedTrackHealth(row, ts, ignores.tracks.get(row.path)).score, row.path)
      return rows.length
    })
    const updated = update()
    deps.log.info('library', `Health recomputed for ${updated} track(s)`)
    return { updated }
  })

  // Health breakdown: for a set of paths, each failing check (missing tag,
  // missing art, integrity checks, album gain differs) with how many tracks
  // fail it, a label, its fix (healthFixes.ts) and a hint; the issues
  // grouped by fix; and each track's integrity hits. Read
  // from the index only, so not confined to the library folder; the one
  // exception is the last bytes of FLAC files whose decode failed on extra
  // data, to tell a tag block from junk (decodeErrors.ts).
  // Ignored issues are left out; ignored: true lists them apart, with the
  // reasons given and when they were first ignored.
  app.post<{ Body: { paths: string[]; ignored?: boolean } }>('/api/library/health-issues', {
    schema: { body: object({ paths: optionalPathList, ignored: { type: 'boolean' } }, ['paths']) },
  }, async req => {
    const config = await deps.config()
    const db = deps.db()
    const rows = req.body.paths.flatMap(p => getTrackByPath(db, p) ?? [])
    const policy = healthPolicy(config)
    const ignores = loadHealthIgnores(db)
    const { issues, ignored, total } = healthIssues(rows, policy, ignores)
    // Integrity hits by track, with what is wrong: the file is the thing to fix
    const tracks = rows.flatMap(row => storedTrackHealth(row, policy, ignores.tracks.get(row.path)).issues
      .filter(i => i.detail !== undefined)
      .map(i => ({ path: row.path, key: i.key, ...issueLabel(i), ...(i.severity ? { severity: i.severity } : {}), detail: i.detail, actions: issueActions(i), ...decodeAdvice(i.key, row, null, policy.tagFormats) })))
    // FLAC files whose decode failed on bytes after the audio: their last
    // bytes say whether those are a tag block (non-standard tags) or junk
    for (const t of tracks) {
      if (!('advice' in t) || !mayBeTagBlocks(t.advice)) continue
      const row = rows.find(r => r.path === t.path)!
      const endTags = await flacEndTags(row.path).catch(() => null)
      if (endTags) Object.assign(t, decodeAdvice(t.key, row, endTags, policy.tagFormats))
    }
    // Album checks about some files (surplus tracks): each file, with what makes it so
    const byAlbum = new Map<string, typeof rows>()
    for (const row of rows) byAlbum.set(albumIdentity(row), [...(byAlbum.get(albumIdentity(row)) ?? []), row])
    for (const [identity, albumRows] of byAlbum) {
      for (const issue of albumHealth(albumRows, policy, ignores.albums.get(identity), ignores.tracks).issues) {
        for (const f of issue.files ?? []) tracks.push({ path: f.path, key: issue.key, ...issueLabel(issue), detail: f.detail, actions: issueActions(issue) })
      }
    }
    // The art step needs a release ID for the Cover Art Archive
    const hasReleaseId = rows.some(row => {
      const ids = fileIdentifiers(JSON.parse(row.tags_json || '{}'))
      return ids.releaseIds.length > 0 || ids.releaseGroupIds.length > 0
    })
    // Album gain differs: what differs and why ReplayGain left it so
    const gainWhy = issues.some(i => i.key === ALBUM_GAIN_DIFFERS) ? albumGainWhy(rows) : null
    return {
      total,
      issues: issues.map(i => {
        const why = i.key === ALBUM_GAIN_DIFFERS ? gainWhy : null
        // Decode errors: how many files need which action (decodeErrors.ts)
        const advised = decodeIssueHint(tracks.flatMap(t => (t.key === i.key && t.advice ? [t.advice] : [])))
        // A check scored only as info here (decode errors from kept tags) says so
        return { ...i, ...issueLabel(i), ...(i.severity === 'info' ? { severity: i.severity } : {}), ...albumCheckFlag(i.key), fix: issueFix(i), actions: issueActions(i), hint: why ? `${why.detail} ${why.fix}` : advised ?? issueHint(i), ...(why ? { detail: why.detail } : {}) }
      }),
      fixes: fixGroups(issues, { hasReleaseId, mixedReleases: mixedFolders(rows).length > 0 }),
      hasReleaseId,
      tracks,
      ...(req.body.ignored ? { ignored: ignoredIssues(ignored, ignoreNotes(db, rows.map(r => r.path))) } : {}),
    }
  })

  // Ignore a health issue where it occurs on these tracks: an album check on
  // their albums, any other check on each track that fails it. It stops
  // counting until it is un-ignored or its facts change. reason is optional.
  // always: an album check is ignored on the album whatever its facts become.
  const ignoreBody = object({ paths: pathList, key: requiredString, reason: { type: ['string', 'null'], maxLength: 500 }, always: { type: 'boolean' } }, ['paths', 'key'])
  app.post<{ Body: { paths: string[]; key: string; reason?: string | null; always?: boolean } }>('/api/library/health-ignores', {
    schema: { body: ignoreBody },
  }, async req => ignoreIssue(deps.db(), healthPolicy(await deps.config()), req.body))

  // Moves surplus tracks out to the holding folder, once the user confirmed
  // the list. Each must be one the surplus check names now.
  app.post<{ Body: { paths: string[]; confirmed: true } }>('/api/library/surplus/move', {
    schema: { body: object({ paths: pathList, confirmed: { type: 'boolean', const: true } }, ['paths', 'confirmed']) },
  }, async (req, reply) => {
    await deps.guardPaths(req.body.paths)
    const config = await deps.config()
    const readError = refuseOnConfigReadError(config, 'Moving surplus tracks')
    if (readError) { reply.code(500); return { error: readError } }
    let result
    try {
      result = await moveSurplus(deps.db(), config, healthPolicy(config), req.body.paths)
    } catch (err) {
      if (!(err instanceof ResolveRefused)) throw err
      reply.code(400); return { error: err.message }
    }
    for (const m of result.moved) deps.log.info('library', 'Moved a surplus track to the holding folder', { path: m.to, details: { from: m.path } })
    for (const e of result.errors) deps.log.error('library', `Surplus track not moved: ${e.error}`, { path: e.path })
    if (result.errors.length && !result.moved.length) { reply.code(500); return { error: result.errors[0].error, ...result } }
    return result
  })

  // Splitting folders that mix releases into one folder per release
  // (splitReleases.ts). The preview lists every move; the split runs only as
  // previewed, once the user confirmed.
  const folderFilesSchema = { type: 'string', enum: ['majority', 'copy'] }
  app.post<{ Body: { paths: string[]; folderFiles?: FolderFiles } }>('/api/library/split-releases/preview', {
    schema: { body: object({ paths: pathList, folderFiles: folderFilesSchema }, ['paths']) },
  }, async (req, reply) => {
    await deps.guardPaths(req.body.paths)
    try {
      return { folders: await planSplit(deps.db(), await deps.config(), req.body.paths, req.body.folderFiles) }
    } catch (err) {
      if (!(err instanceof ResolveRefused)) throw err
      reply.code(400); return { error: err.message }
    }
  })

  const moveItem = object({ from: pathString, to: pathString }, ['from', 'to'])
  const folderFileItem = object({ from: pathString, to: pathString, copy: { type: 'boolean' } }, ['from', 'to', 'copy'])
  app.post<{ Body: { paths: string[]; moves: SplitMove[]; folderFiles?: FolderFiles; folderFileMoves?: FolderFileMove[]; confirmed: true } }>('/api/library/split-releases', {
    schema: {
      body: object({
        paths: pathList, moves: { type: 'array', items: moveItem, maxItems: MAX_PATHS }, folderFiles: folderFilesSchema,
        folderFileMoves: { type: 'array', items: folderFileItem, maxItems: MAX_PATHS },
        confirmed: { type: 'boolean', const: true },
      }, ['paths', 'moves', 'confirmed']),
    },
  }, async (req, reply) => {
    await deps.guardPaths(req.body.paths)
    const config = await deps.config()
    const readError = refuseOnConfigReadError(config, 'Splitting releases')
    if (readError) { reply.code(500); return { error: readError } }
    let result
    try {
      result = await splitReleases(deps.db(), config, healthPolicy(config), req.body)
    } catch (err) {
      if (!(err instanceof ResolveRefused)) throw err
      reply.code(400); return { error: err.message }
    }
    for (const m of result.moved) deps.log.info('library', 'Moved a track to the folder of its release', { path: m.to, details: { from: m.from } })
    for (const e of result.errors) deps.log.error('library', `Track not moved to the folder of its release: ${e.error}`, { path: e.path })
    if (result.errors.length && !result.moved.length) { reply.code(500); return { error: result.errors[0].error, ...result } }
    return result
  })

  app.post<{ Body: { paths: string[]; key: string } }>('/api/library/health-ignores/remove', {
    schema: { body: object({ paths: pathList, key: requiredString }, ['paths', 'key']) },
  }, async req => unignoreIssue(deps.db(), healthPolicy(await deps.config()), req.body))

  // The duplicates fix: the copies of each duplicated track in the albums of
  // these tracks, side by side (format, audio, size, integrity, the tags that
  // differ, art), and the holding folder copies are moved to
  app.post<{ Body: { paths: string[] } }>('/api/library/duplicates', {
    schema: { body: object({ paths: pathList }, ['paths']) },
  }, async req => {
    const config = await deps.config()
    const sets = await duplicateDetails(deps.db(), req.body.paths, config, healthPolicy(config))
    return { sets, holdingFolder: config.duplicatesFolder }
  })

  // Removes the copies the user did not keep, after the user confirmed the
  // list: moved to the holding folder (or deleted). Each set must keep a copy.
  app.post<{ Body: { keep: string[]; remove: string[]; action: 'move' | 'delete'; confirmed: true } }>('/api/library/duplicates/resolve', {
    schema: {
      body: object({
        keep: pathList,
        remove: pathList,
        action: { type: 'string', enum: ['move', 'delete'] },
        confirmed: { type: 'boolean', const: true },
      }, ['keep', 'remove', 'action', 'confirmed']),
    },
  }, async (req, reply) => {
    const { keep, remove, action } = req.body
    await deps.guardPaths([...keep, ...remove])
    const config = await deps.config()
    const readError = refuseOnConfigReadError(config, 'Removing duplicates')
    if (readError) { reply.code(500); return { error: readError } }
    let result
    try {
      result = await resolveDuplicates(deps.db(), config, { keep, remove, action })
    } catch (err) {
      if (!(err instanceof ResolveRefused)) throw err
      reply.code(400); return { error: err.message }
    }
    for (const m of result.moved) deps.log.info('library', 'Moved a duplicate to the holding folder', { path: m.to, details: { from: m.path } })
    if (result.deleted.length) deps.log.info('library', `Deleted ${result.deleted.length} duplicate(s)`, { details: { files: result.deleted } })
    for (const e of result.errors) deps.log.error('library', `Duplicate not removed: ${e.error}`, { path: e.path })
    if (result.errors.length && !result.moved.length && !result.deleted.length) {
      reply.code(500); return { error: result.errors[0].error, ...result }
    }
    return result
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

/** album: true on an album check: it can be ignored on the album as a whole (always). */
const albumCheckFlag = (key: string) => isAlbumCheck(key) ? { album: true } : {}

/** Ignored issue counts as the Health page shows them: labelled, with the reasons and date. */
function ignoredIssues(counts: ReturnType<typeof healthIssues>['ignored'], notes: ReturnType<typeof ignoreNotes>) {
  return counts.map(i => ({ ...i, ...issueLabel(i), ...albumCheckFlag(i.key), ignored: true, reasons: notes.get(i.key)?.reasons ?? [], since: notes.get(i.key)?.since ?? null }))
}
