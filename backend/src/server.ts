import Fastify from 'fastify'
import cors from '@fastify/cors'
import fastifyStatic from '@fastify/static'
import fs from 'fs/promises'
import os from 'os'
import path from 'path'
import { fileURLToPath } from 'url'
import {
  extractAllFlacArt, extractAllMp3Art,
  listFolderImages, findFolderCover, removeEmbeddedArt, addEmbeddedArt,
  pictureTypeLabel, type ArtImage,
} from './art.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
import { readConfig, writeConfig, Config } from './config.js'
import { getVersion } from './version.js'
import { matchFilesToTracks, type FileTrackInfo } from './pipeline/trackMatch.js'
import { initDrivers, driverFor } from './drivers/index.js'
import { CliTagDriver } from './drivers/CliTagDriver.js'
import { getDb, getAllTracks, getLibraryTree, getUnhealthyAlbums, trackToApiRow, getTagPrefs, upsertTagPrefs, deleteTagPrefs, insertPendingSubmissions, getPendingSubmissions, hasPathInQueue, resolveSubmissions, updateSubmissionsChecked, removeStaleSubmissions, getTrackByPath, getTagSchema, blockedReadOnlyKeys, TagSchemaError, upsertTagDefinition, deleteTagDefinition, upsertTagGroup, deleteTagGroup, upsertTagVocabularyValue, deleteTagVocabularyValue } from './db.js'
import { scanLibrary, rebuildLibrary, rescanFile, refreshFixedTracks } from './scanner.js'
import { applyTrackQuery } from './trackQuery.js'
import { deleteLibraryFiles } from './libraryDelete.js'
import { toFileKeys, toLogicalTags } from './tagKeys.js'
import { generateFingerprint, generateFingerprintsBatch } from './fingerprint.js'
import { downloadUrlToInbox, saveUploadedFile, saveUploadedZip, type IngestEvent } from './inbox-ingest.js'
import { processFiles, type ProcessEvent } from './pipeline/process.js'
import { refetchAlbums, type RefetchEvent } from './pipeline/refetchAlbums.js'
import { runReplayGain, libraryReplayGainGroups } from './pipeline/replaygain.js'
import { promoteFiles } from './pipeline/promote.js'
import { auditTags } from './pipeline/tagAudit.js'
import { removeIgnoredTags } from './pipeline/removeIgnoredTags.js'
import { organizeLibrary, reviewLibraryPaths } from './pipeline/organizeLibrary.js'
import { startBatchJob, waitForBatchJob, snapshotJob, listBatchJobs, getBatchJob, dismissBatchJob } from './batch.js'
import { computeHealth } from './pipeline/health.js'
import { lookupAcoustID, submitAcoustID, batchSubmitAcoustID, getSubmissionStatus, listAcoustIDsByMbid } from './pipeline/acoustid.js'
import { ACOUSTID_APP_KEY } from './constants.js'
import { fetchReleaseTracklist, lookupRecording, lookupReleasesText } from './pipeline/musicbrainz.js'
import { fetchCoverArt } from './pipeline/coverart.js'
import { startInboxWatcher } from './watcher.js'
import { applyPuidPgid } from './privileges.js'
import { log, LOG_LEVELS, setLogLevel, getLogLevel, errorDetails, isLogLevel, queryEvents, eventSources, clearEvents, errorsSince } from './eventLog.js'
import { folderProblems } from './folderAccess.js'
import { HttpError, registerErrorHandler } from './httpError.js'
import { settingsChanges } from './settingsChanges.js'
import multipart from '@fastify/multipart'

const PORT = Number(process.env.PORT ?? 3001)
const ART_BODY_LIMIT = 20 * 1024 * 1024 // 20 MB for base64-encoded image uploads

type RebuildResult = { added: number; skipped: number; durationMs: number } | { error: string }
let rgBatchStatus = { running: false, total: 0, done: 0, failed: 0, errors: [] as string[] }
let rebuildStatus: { running: boolean; result: RebuildResult | null } = { running: false, result: null }

/** Logs a cover art change made to several files, and fails the request if any file failed. */
function artOutcome(action: string, paths: string[], results: PromiseSettledResult<unknown>[]): void {
  const done = paths.filter((_, i) => results[i].status === 'fulfilled')
  const failed = paths.flatMap((p, i) => {
    const r = results[i]
    return r.status === 'rejected' ? [{ path: p, error: (r.reason as Error)?.message ?? String(r.reason) }] : []
  })
  if (done.length) log.info('art', `${action}: ${done.length} file(s)`, { path: done.length === 1 ? done[0] : path.dirname(done[0]), details: { files: done } })
  if (failed.length) {
    throw new HttpError(500, `Failed for ${failed.length} track(s): ${failed[0].error}`, { source: 'art', path: failed[0].path, details: { failed } })
  }
}

async function start() {
  const ownershipProblems = applyPuidPgid()
  const config = await readConfig()
  initDrivers(config.bins)
  setLogLevel(config.logLevel)
  log.info('system', `Graffiti ${getVersion()} started`, { details: {
    uid: process.getuid?.(), gid: process.getgid?.(), groups: process.getgroups?.(),
    library: config.libraryPath, inbox: config.inboxPath, backup: config.backupPath, logLevel: getLogLevel(),
  } })
  for (const p of ownershipProblems) log.warn('system', p.problem, { path: p.path })
  for (const p of await folderProblems(config)) log.error('system', p.problem, { path: p.path })

  const app = Fastify({ logger: true })
  // Any request that fails (thrown HttpError or unexpected error) is in the event log
  registerErrorHandler(app)
  await app.register(cors, { origin: true })
  await app.register(multipart, { limits: { fileSize: 2 * 1024 * 1024 * 1024 } })

  if (process.env.NODE_ENV === 'production') {
    const publicDir = path.join(__dirname, '..', 'public')
    await app.register(fastifyStatic, { root: publicDir, wildcard: false })
    app.setNotFoundHandler(async (req, reply) => {
      if (req.url.startsWith('/api')) { reply.code(404); return { error: 'Not found' } }
      return reply.sendFile('index.html')
    })
  }

  // --- Tools status ---

  app.get('/api/tools/status', async () => {
    const config = await readConfig()
    const bins: Record<string, string> = {
      metaflac:      config.bins.metaflac,
      vorbiscomment: config.bins.vorbiscomment,
      AtomicParsley: config.bins.AtomicParsley,
      fpcalc:        config.bins.fpcalc,
      rsgain:        config.bins.rsgain,
      ffprobe:       config.bins.ffprobe,
      ffmpeg:        config.bins.ffmpeg,
    }
    const versionFlags: Record<string, string[]> = {
      metaflac:      ['--version'],
      vorbiscomment: ['--version'],
      AtomicParsley: ['--version'],
      fpcalc:        ['-version'],
      rsgain:        ['--version'],
      ffprobe:       ['-version'],
      ffmpeg:        ['-version'],
    }
    const results: Record<string, { ok: boolean; version: string | null }> = {}
    await Promise.all(
      Object.entries(bins).map(async ([key, bin]) => {
        try {
          const { stdout, stderr } = await import('child_process').then(({ execFile }) =>
            new Promise<{ stdout: string; stderr: string }>((resolve, reject) =>
              execFile(bin, versionFlags[key], (err, stdout, stderr) => {
                // Some tools exit non-zero for --version; treat any output as success
                if (err && !stdout && !stderr) reject(err)
                else resolve({ stdout, stderr })
              })
            )
          )
          const text = (stdout + stderr).trim()
          const match = text.match(/\d+\.\d+[\d.]*/)
          results[key] = { ok: true, version: match ? match[0] : null }
        } catch {
          results[key] = { ok: false, version: null }
        }
      })
    )
    return results
  })

  // --- Settings ---

  app.get('/api/version', async () => ({ version: getVersion() }))

  app.get('/api/settings', async () => readConfig())

  app.put<{ Body: Config }>('/api/settings', async (req, reply) => {
    const before = await readConfig()
    await writeConfig(req.body)
    initDrivers(req.body.bins)
    // What was saved, compared with what was there (secrets show as "changed" only)
    const changes = settingsChanges(before, await readConfig())
    const logChanges = () => {
      const keys = Object.keys(changes)
      if (keys.length) log.info('settings', `Settings changed: ${keys.join(', ')}`, { details: { changes } })
    }
    // Log at whichever of the old and new log levels is more verbose
    const lowering = isLogLevel(req.body.logLevel) && LOG_LEVELS.indexOf(req.body.logLevel) < LOG_LEVELS.indexOf(getLogLevel())
    if (!lowering) logChanges()
    setLogLevel(req.body.logLevel)
    if (lowering) logChanges()
    if (['libraryPath', 'inboxPath', 'backupPath'].some(k => before[k as keyof Config] !== req.body[k as keyof Config])) {
      for (const p of await folderProblems(req.body)) log.error('settings', p.problem, { path: p.path })
    }
    reply.code(204).send()
  })

  // --- Event log ---

  app.get<{ Querystring: { level?: string; source?: string; q?: string; before?: string; limit?: string } }>('/api/events', async req => {
    const { level, source, q, before, limit } = req.query
    return queryEvents(getDb(), {
      minLevel: isLogLevel(level) ? level : undefined,
      source: source || undefined,
      q: q || undefined,
      before: before ? Number(before) : undefined,
      limit: limit ? Number(limit) : undefined,
    })
  })

  app.get('/api/events/sources', async () => ({ sources: eventSources(getDb()) }))

  // New errors/warnings since the user last looked at the log (for the nav marker)
  app.get<{ Querystring: { after?: string } }>('/api/events/summary', async req => errorsSince(getDb(), Number(req.query.after) || 0))

  app.delete('/api/events', async (_req, reply) => {
    clearEvents(getDb())
    log.info('system', 'Event log cleared')
    reply.code(204).send()
  })

  // --- Filesystem browser ---

  app.get<{ Querystring: { path?: string; showHidden?: string } }>('/api/fs/ls', async (req, reply) => {
    const dirPath = req.query.path || config.libraryPath || '/'
    const showHidden = req.query.showHidden === 'true'
    try {
      const entries = await fs.readdir(dirPath, { withFileTypes: true })
      const listed = entries
        .filter(e => showHidden || !e.name.startsWith('.'))
        .filter(e => e.isDirectory() || e.isFile())
        .map(e => ({
          name: e.name,
          path: path.join(dirPath, e.name),
          isDir: e.isDirectory(),
        }))
        .sort((a, b) => {
          if (a.isDir !== b.isDir) return a.isDir ? -1 : 1
          return a.name.localeCompare(b.name)
        })
      return {
        path: dirPath,
        parent: path.dirname(dirPath) !== dirPath ? path.dirname(dirPath) : null,
        entries: listed,
      }
    } catch (err: unknown) {
      reply.code(400)
      return { error: (err as Error).message }
    }
  })

  // --- Album art ---

  app.get<{ Querystring: { path: string; index?: string } }>('/api/art', async (req, reply) => {
    const { path: filePath, index: indexStr } = req.query
    if (!filePath) return reply.code(400).send({ error: 'path required' })

    const ext = path.extname(filePath).toLowerCase()
    const hasIndex = indexStr !== undefined
    const index = hasIndex ? parseInt(indexStr!) : -1

    let result: { data: Buffer; mimeType: string } | null = null

    if (ext === '.flac') {
      const all = await extractAllFlacArt(filePath)
      result = hasIndex ? (all[index] ?? null) : (all.find(a => a.pictureType === 3) ?? all[0] ?? null)
    } else if (ext === '.mp3') {
      const all = await extractAllMp3Art(filePath)
      result = hasIndex ? (all[index] ?? null) : (all.find(a => a.pictureType === 3) ?? all[0] ?? null)
    }

    if (!result) {
      const cover = await findFolderCover(path.dirname(filePath))
      if (cover) {
        const data = await fs.readFile(cover.filePath).catch(() => null)
        if (data) {
          reply.header('Content-Type', cover.mimeType)
          reply.header('Cache-Control', 'public, max-age=300')
          return reply.send(data)
        }
      }
    }

    if (!result) return reply.code(404).send()
    reply.header('Content-Type', result.mimeType)
    reply.header('Cache-Control', 'public, max-age=3600')
    return reply.send(result.data)
  })

  app.get<{ Querystring: { folder: string; sampleTrack?: string } }>('/api/art/list', async (req, reply) => {
    const { folder, sampleTrack } = req.query
    if (!folder) return reply.code(400).send({ error: 'folder required' })

    const embedded: Array<{
      index: number; mimeType: string; pictureType: number
      pictureTypeLabel: string; size: number; url: string
    }> = []

    if (sampleTrack) {
      const ext = path.extname(sampleTrack).toLowerCase()
      let images: ArtImage[] = []
      if (ext === '.flac') images = await extractAllFlacArt(sampleTrack)
      else if (ext === '.mp3') images = await extractAllMp3Art(sampleTrack)

      images.forEach((img, i) => {
        embedded.push({
          index: i,
          mimeType: img.mimeType,
          pictureType: img.pictureType,
          pictureTypeLabel: pictureTypeLabel(img.pictureType),
          size: img.data.length,
          url: `/api/art?path=${encodeURIComponent(sampleTrack)}&index=${i}`,
        })
      })
    }

    const folderFiles = await listFolderImages(folder)
    return {
      embedded,
      folderFiles: folderFiles.map(f => ({
        filePath: f.filePath,
        name: f.name,
        mimeType: f.mimeType,
        url: `/api/art/file?path=${encodeURIComponent(f.filePath)}`,
      })),
    }
  })

  app.post<{
    Body: { trackPaths: string[]; data?: string; fromFilePath?: string; mimeType: string; pictureType?: number }
  }>('/api/art/embed', { bodyLimit: ART_BODY_LIMIT }, async (req, reply) => {
    const { trackPaths, data, fromFilePath, mimeType, pictureType = 3 } = req.body
    if (!trackPaths?.length) return reply.code(400).send({ error: 'trackPaths required' })
    if (!data && !fromFilePath) return reply.code(400).send({ error: 'data or fromFilePath required' })

    const config = await readConfig()
    let imageData: Buffer
    if (fromFilePath) {
      imageData = await fs.readFile(fromFilePath)
    } else {
      const base64 = data!.replace(/^data:[^;]+;base64,/, '')
      imageData = Buffer.from(base64, 'base64')
    }

    const results = await Promise.allSettled(
      trackPaths.map(p => addEmbeddedArt(p, imageData, mimeType, pictureType, config.bins))
    )
    artOutcome('Cover art embedded', trackPaths, results)
    reply.code(204).send()
  })

  app.get<{ Querystring: { releaseId?: string; releaseGroupId?: string; size?: string } }>('/api/art/fetch', async (req, reply) => {
    const { releaseId, releaseGroupId, size } = req.query
    if (!releaseId && !releaseGroupId) return reply.code(400).send({ error: 'releaseId or releaseGroupId required' })
    const sz = size === 'original' ? '' : size === '500' ? '-500' : size === '250' ? '-250' : '-1200'
    let cover: Awaited<ReturnType<typeof fetchCoverArt>>
    try {
      cover = await fetchCoverArt({ releaseId, releaseGroupId }, sz)
    } catch (e) {
      throw HttpError.wrap(e, 'art', { status: 502, message: 'Cover art download failed', details: { releaseId, releaseGroupId } })
    }
    if (!cover) return reply.code(404).send({ error: 'No cover art found' })
    reply.header('X-Cover-Source', cover.source)
    return reply.type(cover.mimeType).send(cover.data)
  })

  app.delete<{ Body: { trackPaths: string[] } }>('/api/art/embed', async (req, reply) => {
    const { trackPaths } = req.body
    if (!trackPaths?.length) return reply.code(400).send({ error: 'trackPaths required' })
    const config = await readConfig()
    const results = await Promise.allSettled(
      trackPaths.map(p => removeEmbeddedArt(p, config.bins))
    )
    artOutcome('Cover art removed', trackPaths, results)
    reply.code(204).send()
  })

  app.get<{ Querystring: { path: string } }>('/api/art/file', async (req, reply) => {
    const { path: filePath } = req.query
    if (!filePath) return reply.code(400).send({ error: 'path required' })
    try {
      const data = await fs.readFile(filePath)
      const ext = path.extname(filePath).toLowerCase()
      const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp'
        : ext === '.gif' ? 'image/gif' : 'image/jpeg'
      reply.header('Content-Type', mime)
      reply.header('Cache-Control', 'no-cache')
      return reply.send(data)
    } catch {
      return reply.code(404).send()
    }
  })

  app.post<{
    Body: { folder: string; filename: string; data: string; mimeType: string }
  }>('/api/art/file', { bodyLimit: ART_BODY_LIMIT }, async (req, reply) => {
    const { folder, filename, data, mimeType: _mime } = req.body
    if (!folder || !filename || !data) return reply.code(400).send({ error: 'folder, filename, data required' })
    const safeName = path.basename(filename)
    if (!safeName) return reply.code(400).send({ error: 'invalid filename' })
    const base64 = data.replace(/^data:[^;]+;base64,/, '')
    const filePath = path.join(folder, safeName)
    try {
      await fs.writeFile(filePath, Buffer.from(base64, 'base64'))
    } catch (err) {
      throw HttpError.wrap(err, 'art', { message: 'Image not saved', path: filePath })
    }
    log.info('art', 'Image saved', { path: filePath })
    reply.code(201).send({ filePath, name: safeName })
  })

  app.delete<{ Body: { filePath: string } }>('/api/art/file', async (req, reply) => {
    const { filePath } = req.body
    if (!filePath) return reply.code(400).send({ error: 'filePath required' })
    try {
      await fs.unlink(filePath)
    } catch (err) {
      throw HttpError.wrap(err, 'art', { message: 'Image not deleted', path: filePath })
    }
    log.info('art', 'Image deleted', { path: filePath })
    reply.code(204).send()
  })

  // --- Tags ---

  app.get('/api/tags/schema', async () => {
    return getTagSchema(getDb())
  })

  // --- Runtime tag schema management ---

  app.put<{ Body: { key: string; label: string; group: string; sortOrder?: number; coreField?: boolean; gridDefault?: boolean; readOnly?: boolean; placeholder?: string | null; multi?: { vorbis: boolean; id3: boolean; mp4: boolean }; standard?: { vorbis: boolean; id3: boolean; mp4: boolean }; nativeKey?: { vorbis: string; id3: string; mp4: string }; notes?: string } }>('/api/tags/schema/definitions', async (req, reply) => {
    const b = req.body
    if (!b?.key || !b?.label || !b?.group) return reply.code(400).send({ error: 'key, label, group required' })
    if (!getTagSchema(getDb()).groups.some(g => g.key === b.group)) return reply.code(400).send({ error: `unknown group "${b.group}"` })
    try {
      upsertTagDefinition(getDb(), { key: b.key, label: b.label, group: b.group, sortOrder: b.sortOrder, coreField: b.coreField, gridDefault: b.gridDefault, readOnly: b.readOnly, placeholder: b.placeholder, multi: b.multi, standard: b.standard, nativeKey: b.nativeKey, notes: b.notes })
    } catch (e) {
      if (e instanceof TagSchemaError) return reply.code(400).send({ error: e.message })
      throw e
    }
    log.info('tags', `Tag definition saved: ${b.key}`, { details: { key: b.key, label: b.label, group: b.group } })
    reply.code(204).send()
  })

  app.delete<{ Body: { key: string } }>('/api/tags/schema/definitions', async (req, reply) => {
    if (!req.body?.key) return reply.code(400).send({ error: 'key required' })
    try { deleteTagDefinition(getDb(), req.body.key) } catch (e) {
      if (e instanceof TagSchemaError) return reply.code(400).send({ error: e.message })
      throw e
    }
    log.info('tags', `Tag definition deleted: ${req.body.key}`)
    reply.code(204).send()
  })

  app.put<{ Body: { key: string; label: string; sortOrder?: number } }>('/api/tags/schema/groups', async (req, reply) => {
    const b = req.body
    if (!b?.key || !b?.label) return reply.code(400).send({ error: 'key, label required' })
    upsertTagGroup(getDb(), { key: b.key, label: b.label, sortOrder: b.sortOrder })
    reply.code(204).send()
  })

  app.delete<{ Body: { key: string } }>('/api/tags/schema/groups', async (req, reply) => {
    if (!req.body?.key) return reply.code(400).send({ error: 'key required' })
    try { deleteTagGroup(getDb(), req.body.key) } catch (e) {
      if (e instanceof TagSchemaError) return reply.code(400).send({ error: e.message })
      throw e
    }
    reply.code(204).send()
  })

  app.put<{ Body: { vocabKey: string; value: string } }>('/api/tags/schema/vocabularies', async (req, reply) => {
    const b = req.body
    if (!b?.vocabKey || !b?.value) return reply.code(400).send({ error: 'vocabKey, value required' })
    upsertTagVocabularyValue(getDb(), b.vocabKey, b.value)
    log.info('tags', `Value added to ${b.vocabKey}: ${b.value}`)
    reply.code(204).send()
  })

  app.delete<{ Body: { vocabKey: string; value: string } }>('/api/tags/schema/vocabularies', async (req, reply) => {
    const b = req.body
    if (!b?.vocabKey || !b?.value) return reply.code(400).send({ error: 'vocabKey, value required' })
    deleteTagVocabularyValue(getDb(), b.vocabKey, b.value)
    log.info('tags', `Value removed from ${b.vocabKey}: ${b.value}`)
    reply.code(204).send()
  })

  app.get<{ Querystring: { path: string } }>('/api/tags', async (req, reply) => {
    const { path: filePath } = req.query
    if (!filePath) return reply.code(400).send({ error: 'path required' })
    const driver = driverFor(filePath)
    const [tags, info] = await Promise.all([
      driver.readTags(filePath),
      driver.readFileInfo(filePath),
    ])
    // logicalTags: the same values keyed by logical key, for editors
    return { path: filePath, driver: driver.name, info, tags, logicalTags: toLogicalTags(tags) }
  })

  app.put<{ Querystring: { path: string }; Body: Record<string, string | string[]> }>(
    '/api/tags',
    async (req, reply) => {
      const { path: filePath } = req.query
      if (!filePath) return reply.code(400).send({ error: 'path required' })
      const blocked = blockedReadOnlyKeys(getDb(), Object.keys(req.body ?? {}))
      if (blocked.length > 0) {
        return reply.code(400).send({ error: 'read-only tag(s) cannot be modified: ' + blocked.join(', ') })
      }
      try {
        const driver = driverFor(filePath)
        // Vorbis comments (FLAC, OGG) are free-form names: write each edit to the
        // name the file already uses for it, to avoid duplicate tags.
        const ext = path.extname(filePath).toLowerCase()
        const writes = ext === '.flac' || ext === '.ogg'
          ? toFileKeys(req.body, await driver.readTags(filePath))
          : req.body
        await driver.writeTags(filePath, writes)
        log.info('tags', 'Tags written', { path: filePath, details: { keys: Object.keys(writes) } })
        await rescanFile(filePath, driver)
      } catch (err) {
        throw HttpError.wrap(err, 'tags', { message: 'Tags not written', path: filePath })
      }
      reply.code(204).send()
    }
  )

  // --- Inbox ---

  app.get('/api/inbox', async (req, reply) => {
    const config = await readConfig()
    if (!config.inboxPath) return reply.code(400).send({ error: 'inboxPath not configured' })

    const AUDIO_EXTS = new Set(['.flac', '.mp3', '.ogg', '.m4a', '.aac', '.wav', '.aiff'])

    interface InboxEntry {
      name: string; path: string; type: 'file' | 'dir'; ext?: string; children?: InboxEntry[]
    }

    async function walk(dir: string): Promise<InboxEntry[]> {
      let entries: import('fs').Dirent[]
      try { entries = await fs.readdir(dir, { withFileTypes: true }) } catch { return [] }

      const result: InboxEntry[] = []
      for (const e of entries) {
        if (e.name.startsWith('.')) continue
        const fullPath = path.join(dir, e.name)
        if (e.isDirectory()) {
          const children = await walk(fullPath)
          if (children.length) result.push({ name: e.name, path: fullPath, type: 'dir', children })
        } else {
          const ext = path.extname(e.name).toLowerCase()
          if (AUDIO_EXTS.has(ext))
            result.push({ name: e.name, path: fullPath, type: 'file', ext: ext.slice(1) })
        }
      }
      return result.sort((a, b) => {
        if (a.type !== b.type) return a.type === 'dir' ? -1 : 1
        return a.name.localeCompare(b.name)
      })
    }

    return { inboxPath: config.inboxPath, entries: await walk(config.inboxPath) }
  })

  app.post<{ Body: { paths: string[]; folderName: string } }>('/api/inbox/cluster', async (req, reply) => {
    const { paths: filePaths, folderName } = req.body
    if (!filePaths?.length || !folderName?.trim()) return reply.code(400).send({ error: 'paths and folderName required' })
    const config = await readConfig()
    const destDir = path.join(config.inboxPath, folderName.trim())
    await fs.mkdir(destDir, { recursive: true })
    const results = await Promise.allSettled(
      filePaths.map(p => fs.rename(p, path.join(destDir, path.basename(p))))
    )
    const failed = results.filter(r => r.status === 'rejected') as PromiseRejectedResult[]
    if (failed.length) return reply.code(500).send({ error: `Failed to move ${failed.length} file(s): ${failed[0].reason?.message}` })
    reply.code(204).send()
  })

  // --- Inbox ingest ---

  app.post<{ Body: { url: string } }>('/api/inbox/add-url', async (req, reply) => {
    const { url } = req.body
    if (!url) { reply.code(400); return { error: 'url required' } }

    reply.hijack()
    const raw = reply.raw
    raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
    })

    const send = (event: IngestEvent) => {
      if (!raw.writableEnded) raw.write(`data: ${JSON.stringify(event)}\n\n`)
    }

    const sendAndLog = (event: IngestEvent) => {
      if (event.phase === 'done') log.info('ingest', `Downloaded ${event.files.length} file(s) to the inbox`, { details: { url, files: event.files } })
      if (event.phase === 'error') log.error('ingest', `Download failed: ${event.message}`, { details: { url } })
      send(event)
    }
    try {
      const config = await readConfig()
      log.info('ingest', 'Downloading to the inbox', { details: { url } })
      await downloadUrlToInbox(url, config.inboxPath, sendAndLog)
    } catch (err: unknown) {
      sendAndLog({ phase: 'error', message: (err as Error).message })
    } finally {
      if (!raw.writableEnded) raw.end()
    }
  })

  app.post('/api/inbox/upload', async (req, reply) => {
    const config = await readConfig()
    const files: string[] = []
    const errors: string[] = []

    for await (const part of req.parts()) {
      if (part.type !== 'file') continue
      const ext = path.extname(part.filename).toLowerCase()
      try {
        if (ext === '.zip') {
          const extracted = await saveUploadedZip(part.file, config.inboxPath, () => {})
          files.push(...extracted)
        } else {
          const saved = await saveUploadedFile(part.file, part.filename, config.inboxPath)
          if (saved) files.push(saved)
          else { await part.file.resume(); errors.push(`${part.filename}: unsupported type`) }
        }
      } catch (e: unknown) {
        errors.push(`${part.filename}: ${(e as Error).message}`)
      }
    }

    if (files.length) log.info('ingest', `Uploaded ${files.length} file(s) to the inbox`, { details: { files } })
    for (const e of errors) log.error('ingest', `Upload failed: ${e}`)
    return { files, errors }
  })

  // --- Inbox tag application ---

  app.post<{ Body: { path: string; tags: Record<string, string> } }>('/api/inbox/apply-tags', async (req, reply) => {
    const { path: filePath, tags } = req.body
    if (!filePath || !tags) { reply.code(400); return { error: 'path and tags required' } }
    const blocked = blockedReadOnlyKeys(getDb(), Object.keys(tags ?? {}))
    if (blocked.length) { reply.code(400); return { error: 'read-only tag(s) cannot be modified: ' + blocked.join(', ') } }
    try {
      const driver = driverFor(filePath)
      // Read existing tags and merge — only overwrite keys that have a non-empty value
      // so we don't wipe genre, replaygain, comments, etc.
      const existing = await driver.readTags(filePath).catch(() => ({}))
      const merged: Record<string, string> = { ...existing as Record<string, string> }
      for (const [k, v] of Object.entries(tags)) {
        if (v !== '' && v !== null && v !== undefined) merged[k] = v
      }
      await driver.writeTags(filePath, merged)
      log.info('tags', 'Tags written', { path: filePath, details: { keys: Object.keys(tags).filter(k => tags[k] !== '' && tags[k] != null) } })
      return { ok: true }
    } catch (err: unknown) {
      throw HttpError.wrap(err, 'tags', { message: 'Tags not written', path: filePath })
    }
  })

  // --- Inbox processing pipeline ---

  app.post<{ Body: { paths: string[]; autoProcess?: boolean } }>('/api/inbox/process', async (req, reply) => {
    const { paths, autoProcess } = req.body
    if (!paths?.length) { reply.code(400); return { error: 'paths required' } }

    reply.hijack()
    const raw = reply.raw
    raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
    })

    const send = (event: ProcessEvent) => {
      if (!raw.writableEnded) raw.write(`data: ${JSON.stringify(event)}\n\n`)
    }

    try {
      const config = await readConfig()
      // Per-session autoProcess override
      const effectiveConfig = autoProcess !== undefined ? { ...config, autoProcess } : config
      await processFiles(paths, effectiveConfig, send)
    } catch (err: unknown) {
      log.error('process', `Processing stopped: ${(err as Error).message}`, { details: errorDetails(err) })
      send({ path: '', phase: 'error', error: (err as Error).message })
    } finally {
      if (!raw.writableEnded) raw.end()
    }
  })

  // --- Inbox ReplayGain ---

  app.post<{ Body: { paths: string[] } }>('/api/library/replaygain', async (req, reply) => {
    const { paths: filePaths } = req.body
    if (!filePaths?.length) { reply.code(400); return { error: 'paths required' } }
    try {
      const config = await readConfig()
      // Group by directory so each album is scanned together for correct album gain
      const byDir = new Map<string, string[]>()
      for (const p of filePaths) {
        const dir = path.dirname(p)
        if (!byDir.has(dir)) byDir.set(dir, [])
        byDir.get(dir)!.push(p)
      }
      const driver = driverFor(filePaths[0])
      for (const [dir, groupPaths] of byDir) {
        try {
          await runReplayGain(groupPaths, config.bins.rsgain, config.replaygainStandard)
        } catch (err) {
          throw HttpError.wrap(err, 'replaygain', { message: 'ReplayGain failed', path: dir })
        }
        log.info('replaygain', `ReplayGain written to ${groupPaths.length} file(s)`, { path: dir })
        await Promise.all(groupPaths.map(p => rescanFile(p, driver)))
      }
      return { ok: true }
    } catch (err: unknown) {
      throw HttpError.wrap(err, 'replaygain', { message: 'ReplayGain failed' })
    }
  })

  app.get('/api/library/replaygain/batch', async () => rgBatchStatus)

  // Background ReplayGain scan for the whole library, or only tracks missing the tag
  app.post<{ Body: { scope?: 'missing' | 'all' } }>('/api/library/replaygain/batch', async (req, reply) => {
    if (rgBatchStatus.running) { reply.code(409); return { error: 'ReplayGain batch already running' } }
    const scope = req.body?.scope === 'all' ? 'all' : 'missing'
    const config = await readConfig()
    const rows = getDb().prepare('SELECT path, tags_json FROM tracks').all() as { path: string; tags_json: string }[]
    const byDir = libraryReplayGainGroups(rows, scope)
    const total = [...byDir.values()].reduce((n, g) => n + g.length, 0)
    rgBatchStatus = { running: total > 0, total, done: 0, failed: 0, errors: [] }
    if (total === 0) return { ok: true, total }
    log.info('replaygain', `Library ReplayGain started (${scope}): ${total} files`)
    void (async () => {
      for (const group of byDir.values()) {
        try {
          await runReplayGain(group, config.bins.rsgain, config.replaygainStandard)
          const driver = driverFor(group[0])
          await Promise.all(group.map(p => rescanFile(p, driver)))
          rgBatchStatus.done += group.length
        } catch (err: unknown) {
          rgBatchStatus.failed += group.length
          if (rgBatchStatus.errors.length < 20) rgBatchStatus.errors.push(`${path.dirname(group[0])}: ${(err as Error).message}`)
          log.error('replaygain', `ReplayGain failed: ${(err as Error).message}`, { path: path.dirname(group[0]), details: errorDetails(err) })
        }
      }
      rgBatchStatus.running = false
      const rgSummary = `Library ReplayGain finished: ${rgBatchStatus.done} done, ${rgBatchStatus.failed} failed`
      if (rgBatchStatus.failed) log.warn('replaygain', rgSummary)
      else log.info('replaygain', rgSummary)
    })()
    return { ok: true, total }
  })

  // Identify library tracks: fingerprint → AcoustID → MusicBrainz → write tags → rescan
  // Identify library tracks: fingerprint → AcoustID lookup → write acoustid_id tag → rescan
  // Check which tag groups are fully present across a set of paths
  app.post<{ Body: { paths: string[] } }>('/api/library/tag-status', async (req, reply) => {
    const { paths: filePaths } = req.body
    if (!filePaths?.length) return { rg: false, acoustid: false, mb: false }
    const db = getDb()
    const placeholders = filePaths.map(() => '?').join(',')
    const rows = db.prepare(`SELECT path, tags_json FROM tracks WHERE path IN (${placeholders})`).all(...filePaths) as { path: string; tags_json: string }[]
    // Only consider paths that exist in the DB
    const found = new Map(rows.map(r => [r.path, JSON.parse(r.tags_json || '{}') as Record<string, unknown>]))
    const allHave = (key: string) => filePaths.every(p => {
      const tags = found.get(p)
      return tags && tags[key] != null && tags[key] !== ''
    })
    return {
      rg:      allHave('replaygain_track_gain'),
      acoustid: allHave('acoustid_id'),
      mb:      ['musicbrainz_recordingid', 'musicbrainz_releaseid', 'musicbrainz_artistid',
                'musicbrainz_releasegroupid', 'musicbrainz_releasetrackid'].every(k => allHave(k)),
    }
  })

  // Identify: fingerprint → AcoustID lookup → write acoustid_id tag → rescan
  app.post<{ Body: { paths: string[] } }>('/api/library/identify', async (req, reply) => {
    const { paths: filePaths } = req.body
    if (!filePaths?.length) { reply.code(400); return { error: 'paths required' } }
    const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
    try {
      const config = await readConfig()
      const userKey = config.musicbrainz?.acoustidUserKey ?? ''
      const canSubmit = !!(userKey && config.musicbrainz?.submitFingerprints)
      const matchedPaths: string[] = []
      const submittedPaths: string[] = []
      const unmatchedPaths: string[] = []
      for (const filePath of filePaths) {
        const fp = await generateFingerprint(filePath, config.bins.fpcalc)
        const matches = await lookupAcoustID(fp.fingerprint, fp.duration, ACOUSTID_APP_KEY)
        if (matches.length) {
          const driver = driverFor(filePath)
          const existing = await driver.readTags(filePath).catch(() => ({}) as Record<string, string>)
          await driver.writeTags(filePath, { ...existing as Record<string, string>, acoustid_id: matches[0].acoustidId })
          await rescanFile(filePath, driver)
          matchedPaths.push(filePath)
        } else if (canSubmit) {
          await submitAcoustID(fp.fingerprint, fp.duration, ACOUSTID_APP_KEY, userKey).catch(e =>
            log.warn('acoustid', `AcoustID submission failed: ${e.message}`, { path: filePath })
          )
          submittedPaths.push(filePath)
        } else {
          unmatchedPaths.push(filePath)
        }
        await sleep(400)
      }
      return {
        ok: true,
        matched:  matchedPaths.length,
        submitted: submittedPaths.length,
        unmatchedPaths,
        hasUserKey: !!userKey,
      }
    } catch (err: unknown) {
      reply.code(500)
      return { error: (err as Error).message }
    }
  })

  // AcoustID submit: batch-fingerprint paths, submit to AcoustID, store submission IDs in the
  // DB queue, and return immediately. A background job checks the queue every 15 min and writes
  // acoustid_id tags once submissions are imported. First checks list_by_mbid to avoid
  // unnecessary submissions when fingerprints already exist in AcoustID from other users.
  app.post<{ Body: { paths: string[]; recordingIds?: Record<string, string> } }>('/api/library/acoustid-submit', async (req, reply) => {
    const { paths: filePaths, recordingIds } = req.body
    if (!filePaths?.length) { reply.code(400); return { error: 'paths required' } }
    const db = getDb()

    try {
      const config = await readConfig()
      const userKey = config.musicbrainz?.acoustidUserKey ?? ''
      if (!userKey) { reply.code(400); return { error: 'No AcoustID user key configured in Settings' } }

      let acoustidTagsWritten = 0
      // Skip paths that already have a pending submission to avoid duplicate submissions
      const pendingPaths = new Set(filePaths.filter(p => !hasPathInQueue(db, p)))

      // Step 1: list_by_mbid — if AcoustID already has fingerprints for these recordings,
      // retrieve and write the acoustid_id immediately without submitting anything.
      const mbidPaths = [...pendingPaths].filter(p => recordingIds?.[p])
      if (mbidPaths.length > 0) {
        log.debug('acoustid', `Checking AcoustID for ${mbidPaths.length} known recording(s)`)
        const mbidToPath = new Map(mbidPaths.map(p => [recordingIds![p], p]))
        const existing = await listAcoustIDsByMbid([...mbidToPath.keys()], ACOUSTID_APP_KEY)
        for (const [mbid, acoustidId] of existing) {
          const filePath = mbidToPath.get(mbid)!
          try {
            const driver = driverFor(filePath)
            const tags = await driver.readTags(filePath).catch(() => ({}) as Record<string, string>)
            await driver.writeTags(filePath, { ...(tags as Record<string, string>), acoustid_id: acoustidId })
            await rescanFile(filePath, driver)
            acoustidTagsWritten++
            pendingPaths.delete(filePath)
            log.info('acoustid', 'AcoustID ID written', { path: filePath, details: { acoustidId } })
          } catch (err) {
            log.warn('acoustid', `Could not write the AcoustID tag: ${(err as Error).message}`, { path: filePath, details: errorDetails(err) })
          }
        }
        log.debug('acoustid', `AcoustID already knew ${existing.size} recording(s); ${pendingPaths.size} left to submit`)
      }

      if (pendingPaths.size === 0) {
        return { ok: true, submitted: 0, acoustidTagsWritten }
      }

      // Step 2: generate fingerprints and batch-submit all remaining paths
      const pathList = [...pendingPaths]

      const ph = pathList.map(() => '?').join(',')
      const dbRows = db.prepare(
        `SELECT path, tags_json FROM tracks WHERE path IN (${ph})`
      ).all(...pathList) as { path: string; tags_json: string }[]
      const tagsByPath = new Map(dbRows.map(r => [r.path, JSON.parse(r.tags_json || '{}') as Record<string, string>]))

      const batchInputs: Array<{ filePath: string; submission: import('./pipeline/acoustid.js').AcoustIDSubmission }> = []
      for (const filePath of pathList) {
        const fp = await generateFingerprint(filePath, config.bins.fpcalc)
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

      const results = await batchSubmitAcoustID(batchInputs.map(b => b.submission), ACOUSTID_APP_KEY, userKey)

      // Store submissions in the queue — background job will poll and write tags
      const queueItems = results
        .filter(r => batchInputs[r.index])
        .map(r => ({ submissionId: r.id, path: batchInputs[r.index].filePath }))
      insertPendingSubmissions(db, queueItems)

      log.info('acoustid', `Submitted ${queueItems.length} fingerprint(s) to AcoustID`, { details: { submissions: queueItems.map(s => s.submissionId) } })

      return { ok: true, submitted: queueItems.length, acoustidTagsWritten }
    } catch (err: unknown) {
      throw HttpError.wrap(err, 'acoustid', { message: 'AcoustID submission failed' })
    }
  })

  // MusicBrainz lookup: fingerprint → AcoustID → MB → return candidate releases per path
  app.post<{ Body: { paths: string[] } }>('/api/library/musicbrainz/lookup', async (req, reply) => {
    const { paths: filePaths } = req.body
    if (!filePaths?.length) { reply.code(400); return { error: 'paths required' } }
    const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
    try {
      const config = await readConfig()
      const creds = config.musicbrainz?.username
        ? { username: config.musicbrainz.username, password: config.musicbrainz.password }
        : undefined

      type PerPath = {
        path: string
        acoustidId: string | null
        recordingId: string | null
        artistId: string | null
        recordingTitle: string | null
        recordingArtist: string | null
        releases: import('./pipeline/musicbrainz.js').MBRelease[]
        error?: string
      }

      const perPath: PerPath[] = []
      const releaseMap = new Map<string, import('./pipeline/musicbrainz.js').MBRelease & { matchCount: number }>()

      for (const filePath of filePaths) {
        try {
          const fp = await generateFingerprint(filePath, config.bins.fpcalc)
          const matches = await lookupAcoustID(fp.fingerprint, fp.duration, ACOUSTID_APP_KEY)
          await sleep(400)
          if (!matches.length || !matches[0].recordingId) {
            perPath.push({ path: filePath, acoustidId: matches[0]?.acoustidId ?? null, recordingId: null, artistId: null, recordingTitle: null, recordingArtist: null, releases: [] })
            continue
          }
          const recording = await lookupRecording(matches[0].recordingId, creds)
          await sleep(creds ? 250 : 1100)
          perPath.push({
            path: filePath,
            acoustidId: matches[0].acoustidId,
            recordingId: recording.id,
            artistId: recording.artistId,
            recordingTitle: recording.title,
            recordingArtist: recording.artist,
            releases: recording.releases,
          })
          for (const rel of recording.releases) {
            if (releaseMap.has(rel.id)) {
              releaseMap.get(rel.id)!.matchCount++
            } else {
              releaseMap.set(rel.id, { ...rel, matchCount: 1 })
            }
          }
        } catch (err) {
          log.warn('musicbrainz', `Lookup failed: ${(err as Error).message}`, { path: filePath, details: errorDetails(err) })
          perPath.push({ path: filePath, acoustidId: null, recordingId: null, artistId: null, recordingTitle: null, recordingArtist: null, releases: [], error: (err as Error).message })
        }
      }

      const releases = Array.from(releaseMap.values())
        .sort((a, b) => b.matchCount - a.matchCount || a.date.localeCompare(b.date))

      return { perPath, releases, totalPaths: filePaths.length }
    } catch (err: unknown) {
      throw HttpError.wrap(err, 'musicbrainz', { message: 'MusicBrainz lookup failed' })
    }
  })

  // MusicBrainz apply: write the user-chosen release ID to each path.
  // allPaths + releaseId are optional: when provided, any path not covered by
  // assignments is position-matched against the release tracklist as a fallback.
  app.post<{ Body: {
    assignments: Array<{ path: string; acoustidId: string; recordingId: string; artistId: string; releaseId: string; releaseGroupId: string; releaseTrackId: string }>
    allPaths?: string[]
    releaseId?: string
  } }>('/api/library/musicbrainz/apply', async (req, reply) => {
    const { assignments, allPaths, releaseId } = req.body
    if (!assignments?.length) { reply.code(400); return { error: 'assignments required' } }
    try {
      const config = await readConfig()
      const creds = config.musicbrainz?.username
        ? { username: config.musicbrainz.username, password: config.musicbrainz.password }
        : undefined
      const mbHeaders: Record<string, string> = {
        'User-Agent': 'GraffitiTagger/1.0 ( https://github.com/graffiti-tagger )',
        Accept: 'application/json',
      }
      if (creds?.username && creds?.password) {
        mbHeaders['Authorization'] = 'Basic ' + Buffer.from(`${creds.username}:${creds.password}`).toString('base64')
      }

      // Always fetch the release when we have a releaseId — it's the single source
      // of truth for releaseGroupId and track IDs. Some recordings appear on many
      // releases so the per-recording lookup may not include this specific release,
      // leaving releaseGroupId/releaseTrackId empty in the assignment data.
      type ReleaseTrack = { recordingId: string; trackId: string }
      let releaseTracks: ReleaseTrack[] = []
      let releaseArtistId = ''
      let releaseGroupId = ''

      if (releaseId) {
        const res = await fetch(
          `https://musicbrainz.org/ws/2/release/${releaseId}?inc=recordings+artist-credits+release-groups&fmt=json`,
          { headers: mbHeaders }
        )
        if (res.ok) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const rel = await res.json() as any
          const ac = rel['artist-credit'] ?? []
          releaseArtistId = (ac.find((x: unknown) => typeof x !== 'string') as { artist?: { id: string } } | undefined)?.artist?.id ?? ''
          releaseGroupId = rel['release-group']?.id ?? ''
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          releaseTracks = (rel.media ?? []).flatMap((m: any) =>
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            (m.tracks ?? []).map((t: any) => ({ recordingId: t.recording?.id ?? '', trackId: t.id ?? '' }))
          )
        }
      }

      const matchedPaths = new Set(assignments.map(a => a.path))
      const unmatchedPaths = (allPaths ?? []).filter(p => !matchedPaths.has(p))

      // Build a map from recordingId → trackId using the release tracklist so matched
      // files can get their correct track ID even if the recording lookup missed it.
      const trackIdByRecording = new Map(releaseTracks.map(t => [t.recordingId, t.trackId]))

      // Write fingerprint-matched files
      for (const { path: filePath, acoustidId, recordingId, artistId, releaseId: rid } of assignments) {
        const pos = (allPaths ?? []).indexOf(filePath)
        // Prefer the track ID from the release tracklist matched by recording ID;
        // fall back to position when the AcoustID recording ID differs from the
        // release's recording (re-recordings, merged MBIDs, alternate pressings).
        const releaseTrackId = trackIdByRecording.get(recordingId) ?? releaseTracks[pos]?.trackId ?? ''
        const driver = driverFor(filePath)
        const existing = await driver.readTags(filePath).catch(() => ({}) as Record<string, string>)
        await driver.writeTags(filePath, {
          ...existing as Record<string, string>,
          acoustid_id:                acoustidId,
          musicbrainz_recordingid:    recordingId,
          musicbrainz_releaseid:      rid,
          musicbrainz_artistid:       artistId || releaseArtistId,
          musicbrainz_releasegroupid: releaseGroupId,
          musicbrainz_releasetrackid: releaseTrackId,
        })
        await rescanFile(filePath, driver)
      }

      // Write unmatched files using position in the full selection
      for (const filePath of unmatchedPaths) {
        const pos = (allPaths ?? []).indexOf(filePath)
        const track = releaseTracks[pos]
        if (!track || !releaseId) continue
        const driver = driverFor(filePath)
        const existing = await driver.readTags(filePath).catch(() => ({}) as Record<string, string>)
        await driver.writeTags(filePath, {
          ...existing as Record<string, string>,
          musicbrainz_recordingid:    track.recordingId,
          musicbrainz_releaseid:      releaseId,
          musicbrainz_artistid:       releaseArtistId,
          musicbrainz_releasegroupid: releaseGroupId,
          musicbrainz_releasetrackid: track.trackId,
        })
        await rescanFile(filePath, driver)
      }

      return { ok: true }
    } catch (err: unknown) {
      reply.code(500)
      return { error: (err as Error).message }
    }
  })

  // MusicBrainz text search: query by artist + album name
  app.post<{ Body: { artist?: string; album?: string } }>('/api/library/musicbrainz/search', async (req, reply) => {
    const { artist, album } = req.body
    if (!artist && !album) { reply.code(400); return { error: 'artist or album required' } }
    try {
      const config = await readConfig()
      const creds = config.musicbrainz?.username
        ? { username: config.musicbrainz.username, password: config.musicbrainz.password }
        : undefined
      const releases = await lookupReleasesText(artist ?? '', album ?? '', creds, 25)
      return { releases }
    } catch (err: unknown) {
      throw HttpError.wrap(err, 'musicbrainz', { message: 'MusicBrainz search failed', details: { artist, album } })
    }
  })

  // MusicBrainz release-tracklist: a release's tracklist for the review dialog (read-only).
  // With `files`, also returns which track each file matches (by recording, disc/track
  // number or unique title; never by list order). Unmatched files map to null.
  app.post<{ Body: { releaseId: string; files?: FileTrackInfo[] } }>('/api/library/musicbrainz/release-tracklist', async (req, reply) => {
    const { releaseId, files } = req.body
    if (!releaseId) { reply.code(400); return { error: 'releaseId required' } }
    try {
      const config = await readConfig()
      const creds = config.musicbrainz?.username
        ? { username: config.musicbrainz.username, password: config.musicbrainz.password }
        : undefined
      const release = await fetchReleaseTracklist(releaseId, creds)
      const assignments = files?.length ? matchFilesToTracks(files, release.tracks) : {}
      return { ...release, assignments }
    } catch (err: unknown) {
      throw HttpError.wrap(err, 'musicbrainz', { message: 'Could not load the MusicBrainz release', details: { releaseId } })
    }
  })

  // MusicBrainz apply-from-release: write a release's IDs to files, matching each file to
  // its track by recording, disc/track number or unique title. Files that can't be matched
  // get only the release-level IDs and are reported in `unmatched`.
  app.post<{ Body: { paths: string[]; releaseId: string } }>('/api/library/musicbrainz/apply-from-release', async (req, reply) => {
    const { paths: filePaths, releaseId } = req.body
    if (!filePaths?.length) { reply.code(400); return { error: 'paths required' } }
    if (!releaseId) { reply.code(400); return { error: 'releaseId required' } }
    try {
      const config = await readConfig()
      const creds = config.musicbrainz?.username
        ? { username: config.musicbrainz.username, password: config.musicbrainz.password }
        : undefined
      const release = await fetchReleaseTracklist(releaseId, creds)
      if (!release.releaseGroupId) console.warn(`apply-from-release: release ${releaseId} has no release-group id in API response`)

      const first = (v: unknown) => String(Array.isArray(v) ? (v[0] ?? '') : (v ?? ''))
      const existingByPath = new Map<string, Record<string, string>>()
      for (const p of filePaths) {
        const existing = await driverFor(p).readTags(p).catch(() => ({}) as Record<string, string>)
        existingByPath.set(p, existing as Record<string, string>)
      }
      const assignments = matchFilesToTracks(filePaths.map(p => {
        const t = existingByPath.get(p) as Record<string, unknown>
        return {
          path: p,
          tracknumber: first(t.tracknumber),
          discnumber: first(t.discnumber),
          title: first(t.title),
          recordingId: first(t.musicbrainz_recordingid) || undefined,
        }
      }), release.tracks)

      const unmatched: string[] = []
      for (const p of filePaths) {
        const index = assignments[p]
        const track = index == null ? undefined : release.tracks[index]
        if (!track) unmatched.push(p)
        const ids: Record<string, string> = {
          musicbrainz_releaseid:      releaseId,
          musicbrainz_artistid:       release.artistId,
          musicbrainz_releasegroupid: release.releaseGroupId,
        }
        if (track) {
          ids.musicbrainz_recordingid = track.recordingId
          ids.musicbrainz_releasetrackid = track.trackId
        }
        const driver = driverFor(p)
        await driver.writeTags(p, { ...existingByPath.get(p), ...ids })
        await rescanFile(p, driver)
      }
      return { ok: true, unmatched }
    } catch (err: unknown) {
      reply.code(500)
      return { error: (err as Error).message }
    }
  })

  // MusicBrainz enrich: fetch release metadata and build a per-track tag diff vs current DB tags
  app.post<{ Body: {
    paths: string[]
    releaseId: string
    assignments?: Array<{ path: string; acoustidId: string; recordingId: string; artistId: string }>
  } }>('/api/library/musicbrainz/enrich', async (req, reply) => {
    const { paths, releaseId, assignments } = req.body
    if (!paths?.length || !releaseId) { reply.code(400); return { error: 'paths and releaseId required' } }
    try {
      const config = await readConfig()
      const mbHeaders: Record<string, string> = {
        'User-Agent': 'GraffitiTagger/1.0 ( https://github.com/graffiti-tagger )',
        Accept: 'application/json',
      }
      if (config.musicbrainz?.username && config.musicbrainz?.password) {
        mbHeaders['Authorization'] = 'Basic ' + Buffer.from(`${config.musicbrainz.username}:${config.musicbrainz.password}`).toString('base64')
      }

      const relRes = await fetch(
        `https://musicbrainz.org/ws/2/release/${releaseId}?inc=recordings+artist-credits+release-groups+labels+media&fmt=json`,
        { headers: mbHeaders }
      )
      if (!relRes.ok) {
        const body = await relRes.text().catch(() => '')
        throw new Error(`MusicBrainz HTTP ${relRes.status}${body ? `: ${body.slice(0, 120)}` : ''}`)
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const rel = await relRes.json() as any

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const joinAc = (ac: any[]): string =>
        (ac ?? []).map((x: unknown) => typeof x === 'string' ? x : (x as { artist?: { name: string } }).artist?.name ?? '').join('')
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const getAcId = (ac: any[]): string =>
        ((ac ?? []).find((x: unknown) => typeof x !== 'string') as { artist?: { id: string } } | undefined)?.artist?.id ?? ''

      const releaseTitle: string  = rel.title ?? ''
      const releaseAc             = rel['artist-credit'] ?? []
      const releaseArtist: string = joinAc(releaseAc)
      const releaseArtistId       = getAcId(releaseAc)
      const releaseGroupId: string = rel['release-group']?.id ?? ''
      const releaseDate: string   = rel.date ?? ''
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const labelInfo: any[]      = rel['label-info'] ?? []
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const firstLabel            = labelInfo.find((li: any) => li.label?.name)
      const releaseLabel: string  = firstLabel?.label?.name ?? ''
      const releaseCatalogNo: string = firstLabel?.['catalog-number'] ?? ''

      type TrackInfo = {
        recordingId: string; trackId: string; title: string
        artist: string; artistId: string
        trackNumber: string; trackCount: number; discNumber: number; discCount: number
      }
      const discCount: number = (rel.media ?? []).length
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const allTracks: TrackInfo[] = (rel.media ?? []).flatMap((m: any, di: number) =>
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (m.tracks ?? []).map((t: any) => {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const tAc: any[] = t['artist-credit'] ?? t.recording?.['artist-credit'] ?? []
          return {
            recordingId: t.recording?.id ?? '',
            trackId:     t.id ?? '',
            title:       t.title || t.recording?.title || '',
            artist:      joinAc(tAc) || releaseArtist,
            artistId:    getAcId(tAc) || releaseArtistId,
            trackNumber: t.number ?? String(t.position ?? ''),
            trackCount:  m['track-count'] ?? 0,
            discNumber:  di + 1,
            discCount,
          }
        })
      )

      const assignmentByPath = new Map((assignments ?? []).map(a => [a.path, a]))
      const trackByRecordingId = new Map(allTracks.map(t => [t.recordingId, t]))

      const db = getDb()
      const ph = paths.map(() => '?').join(',')
      const dbRows = db.prepare(
        `SELECT path, tags_json FROM tracks WHERE path IN (${ph})`
      ).all(...paths) as { path: string; tags_json: string }[]
      const tagsByPath = new Map(
        dbRows.map(r => [r.path, JSON.parse(r.tags_json || '{}') as Record<string, string | string[]>])
      )
      const prefsMap = getTagPrefs(db, paths)

      const TAG_LABELS: Record<string, string> = {
        title: 'Title', artist: 'Artist', albumartist: 'Album Artist',
        album: 'Album', tracknumber: 'Track #', tracktotal: 'Total Tracks',
        discnumber: 'Disc #', disctotal: 'Total Discs',
        date: 'Date', label: 'Label', catalognumber: 'Catalog #',
      }

      const normalise = (v: unknown): string => {
        if (v == null) return ''
        const s = Array.isArray(v) ? v[0] : v
        return String(s ?? '').trim()
      }

      const enriched = paths.map((filePath, pos) => {
        const assignment     = assignmentByPath.get(filePath)
        const assignedRecId  = assignment?.recordingId ?? ''
        const acoustidId     = assignment?.acoustidId  ?? ''
        const assignArtistId = assignment?.artistId    ?? ''

        const trackInfo: TrackInfo | undefined =
          (assignedRecId ? trackByRecordingId.get(assignedRecId) : undefined) ?? allTracks[pos]

        // Prefer the assignment's recording ID (from fingerprint match), fall back to
        // the position-matched track's ID (used when coming from manual MB search)
        const recordingId = assignedRecId || trackInfo?.recordingId || ''

        const currentTags = tagsByPath.get(filePath) ?? {}
        const pathPrefs   = prefsMap.get(filePath)  ?? new Set<string>()

        const proposed: Record<string, string> = {}
        if (trackInfo) {
          proposed.title       = trackInfo.title
          proposed.artist      = trackInfo.artist
          proposed.albumartist = releaseArtist
          proposed.album       = releaseTitle
          proposed.tracknumber = trackInfo.trackNumber
          proposed.tracktotal  = String(trackInfo.trackCount)
          proposed.discnumber  = String(trackInfo.discNumber)
          proposed.disctotal   = String(trackInfo.discCount)
          proposed.date        = releaseDate
          if (releaseLabel)     proposed.label         = releaseLabel
          if (releaseCatalogNo) proposed.catalognumber = releaseCatalogNo
        }

        const diffs = Object.entries(proposed)
          .filter(([key, proposedVal]) => {
            const cur = normalise(currentTags[key])
            const pro = proposedVal.trim()
            if (!pro) return false
            // Normalise tracknumber/discnumber for comparison (strip /total suffix)
            if (key === 'tracknumber' || key === 'discnumber') {
              return (cur.split('/')[0].trim() || '0') !== (pro.split('/')[0].trim() || '0')
            }
            return cur !== pro
          })
          .map(([key, proposedVal]) => ({
            key,
            label: TAG_LABELS[key] ?? key,
            current: normalise(currentTags[key]),
            proposed: proposedVal,
            preferLocal: pathPrefs.has(key),
          }))

        const artistId = trackInfo?.artistId || assignArtistId || releaseArtistId
        const identTags: Record<string, string> = {
          musicbrainz_releaseid:      releaseId,
          musicbrainz_artistid:       artistId,
          musicbrainz_releasegroupid: releaseGroupId,
          musicbrainz_releasetrackid: trackInfo?.trackId ?? '',
        }
        if (recordingId) identTags.musicbrainz_recordingid = recordingId
        if (acoustidId)  identTags.acoustid_id             = acoustidId

        return { path: filePath, filename: filePath.split('/').pop() ?? filePath, diffs, identTags }
      })

      return {
        releaseTitle,
        releaseArtist,
        releaseDate,
        releaseLabel,
        tracks:      enriched.map(({ path, filename, diffs }) => ({ path, filename, diffs })),
        identifiers: enriched.map(({ path, identTags: tags }) => ({ path, tags })),
      }
    } catch (err: unknown) {
      throw HttpError.wrap(err, 'musicbrainz', { message: 'Could not load the MusicBrainz release', details: { releaseId } })
    }
  })

  // MusicBrainz apply-tags: write approved metadata + identifier tags, persist tag preferences
  app.post<{ Body: {
    writes?: Array<{ path: string; tags: Record<string, string> }>
    prefsToSet?: Array<{ path: string; tagKey: string }>
    prefsToClear?: Array<{ path: string; tagKey: string }>
  } }>('/api/library/musicbrainz/apply-tags', async (req, reply) => {
    const { writes, prefsToSet, prefsToClear } = req.body
    for (const w of writes ?? []) {
      const blocked = blockedReadOnlyKeys(getDb(), Object.keys(w.tags ?? {}))
      if (blocked.length) { reply.code(400); return { error: 'read-only tag(s) cannot be modified: ' + blocked.join(', ') } }
    }
    let current: string | undefined
    try {
      for (const { path: filePath, tags } of writes ?? []) {
        current = filePath
        const driver = driverFor(filePath)
        const existing = await driver.readTags(filePath).catch(() => ({}) as Record<string, string>)
        await driver.writeTags(filePath, { ...existing as Record<string, string>, ...tags })
        log.info('tags', 'MusicBrainz tags written', { path: filePath, details: { keys: Object.keys(tags ?? {}) } })
        await rescanFile(filePath, driver)
      }
      current = undefined
      const db = getDb()
      upsertTagPrefs(db, prefsToSet ?? [])
      deleteTagPrefs(db, prefsToClear ?? [])
      return { ok: true }
    } catch (err: unknown) {
      throw HttpError.wrap(err, 'tags', { message: 'MusicBrainz tags not written', path: current })
    }
  })

  app.post<{ Body: { paths: string[] } }>('/api/inbox/replaygain', async (req, reply) => {
    const { paths: filePaths } = req.body
    if (!filePaths?.length) { reply.code(400); return { error: 'paths required' } }
    try {
      const config = await readConfig()
      await runReplayGain(filePaths, config.bins.rsgain, config.replaygainStandard)
      log.info('replaygain', `ReplayGain written to ${filePaths.length} file(s)`, { path: path.dirname(filePaths[0]) })
      return { ok: true }
    } catch (err: unknown) {
      throw HttpError.wrap(err, 'replaygain', { message: 'ReplayGain failed', path: path.dirname(filePaths[0]) })
    }
  })

  // --- Inbox promote to library ---

  // copy: files to copy into the library, leaving the original in the inbox
  app.post<{ Body: { paths: string[]; copy?: string[] } }>('/api/inbox/promote', async (req, reply) => {
    const { paths: filePaths, copy } = req.body
    if (!filePaths?.length) { reply.code(400); return { error: 'paths required' } }

    const config = await readConfig()
    if (!config.libraryPath) { reply.code(400); return { error: 'libraryPath not configured' } }

    const { promoted, errors, warnings } = await promoteFiles(filePaths, config, { copy })
    if (errors.length > 0 && promoted.length === 0) {
      reply.code(500)
      return { error: errors[0].error, errors, warnings }
    }
    return { promoted, errors, warnings }
  })

  // --- Background batch jobs (process → ReplayGain → promote) ---

  app.post<{ Body: { paths: string[]; replaygain?: boolean; promote?: boolean; copy?: boolean } }>('/api/inbox/batch', async (req, reply) => {
    const { paths, replaygain = true, promote = true, copy = false } = req.body
    if (!paths?.length) { reply.code(400); return { error: 'paths required' } }
    const config = await readConfig()
    if (promote && !config.libraryPath) { reply.code(400); return { error: 'libraryPath not configured' } }
    const job = startBatchJob(paths, config, { replaygain, promote, copy })
    reply.code(202)
    return snapshotJob(job)
  })

  app.get('/api/inbox/batch', async () => listBatchJobs().map(snapshotJob))

  app.get<{ Params: { id: string } }>('/api/inbox/batch/:id', async (req, reply) => {
    const job = getBatchJob(req.params.id)
    if (!job) { reply.code(404); return { error: 'job not found' } }
    return snapshotJob(job)
  })

  app.delete<{ Params: { id: string } }>('/api/inbox/batch/:id', async (req, reply) => {
    if (!dismissBatchJob(req.params.id)) { reply.code(409); return { error: 'job not found or still running' } }
    reply.code(204).send()
  })

  // --- Fingerprints ---

  app.get<{ Querystring: { path: string } }>('/api/fingerprint', async (req, reply) => {
    const { path: filePath } = req.query
    if (!filePath) return reply.code(400).send({ error: 'path required' })
    const config = await readConfig()
    try {
      return await generateFingerprint(filePath, config.bins.fpcalc)
    } catch (err: unknown) {
      reply.code(500)
      return { error: (err as Error).message }
    }
  })

  app.post<{ Body: { paths: string[] } }>('/api/fingerprint/batch', async (req, reply) => {
    const { paths } = req.body
    if (!paths?.length) return reply.code(400).send({ error: 'paths required' })
    const config = await readConfig()
    const resultMap = await generateFingerprintsBatch(paths, config.bins.fpcalc)
    const results: Record<string, { duration: number; fingerprint: string } | { error: string }> = {}
    for (const [p, r] of resultMap) {
      results[p] = r instanceof Error ? { error: r.message } : r
    }
    return results
  })

  // --- Library ---

  app.get('/api/library/rebuild/status', async () => rebuildStatus)

  app.post('/api/library/rebuild', async (req, reply) => {
    if (rebuildStatus.running) {
      reply.code(409)
      return { error: 'Rebuild already in progress' }
    }
    const config = await readConfig()
    if (!config.libraryPath) {
      reply.code(400)
      return { error: 'Library path not configured — check Settings > Folders' }
    }
    rebuildStatus = { running: true, result: null }
    reply.code(202).send({ running: true })
    const driver = new CliTagDriver(config.bins, { batchFlac: config.batchFlac })
    log.info('library', 'Full library rebuild started', { path: config.libraryPath })
    rebuildLibrary(config.libraryPath, driver)
      .then(result => {
        rebuildStatus = { running: false, result }
        log.info('library', `Library rebuild finished: ${result.added} tracks indexed`, { details: { ...result } })
      })
      .catch(err => {
        rebuildStatus = { running: false, result: { error: (err as Error).message } }
        log.error('library', 'Library rebuild failed', { details: errorDetails(err) })
      })
  })

  app.post('/api/library/scan', async (req, reply) => {
    const config = await readConfig()
    if (!config.libraryPath) {
      reply.code(400)
      return { error: 'Library path not configured — check Settings > Folders' }
    }
    log.info('library', 'Library scan started', { path: config.libraryPath })
    try {
      const driver = new CliTagDriver(config.bins, { batchFlac: config.batchFlac })
      const result = await scanLibrary(config.libraryPath, driver)
      log.info('library', 'Library scan finished', { details: { ...result } })
      return result
    } catch (err: unknown) {
      throw HttpError.wrap(err, 'library', { message: 'Library scan failed', path: config.libraryPath })
    }
  })

  app.get<{ Querystring: {
    limit?: string; offset?: string
    sortKey?: string; sortDir?: string
    filters?: string; exact?: string; empty?: string
  } }>('/api/library/tracks', async (req) => {
    const config = await readConfig()
    const db = getDb()
    // Pagination is opt-in: when `limit` is omitted, return all (filtered) tracks
    // (backward compatible for dashboard / batch refetch / unhealthy panel).
    const limitNum = Number(req.query.limit)
    const limit = req.query.limit && Number.isFinite(limitNum) ? Math.min(Math.max(Math.floor(limitNum), 0), 1000) : null
    const offsetNum = Number(req.query.offset ?? '0')
    const offset = Number.isFinite(offsetNum) ? Math.max(Math.floor(offsetNum), 0) : 0
    const parseMap = (raw?: string): Record<string, string> => {
      if (!raw) return {}
      try {
        const parsed: unknown = JSON.parse(raw)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
        return Object.fromEntries(Object.entries(parsed).map(([k, v]) => [k, String(v ?? '')]))
      } catch { return {} }
    }
    const filters = parseMap(req.query.filters)
    const exact = parseMap(req.query.exact)
    const emptyOnly = req.query.empty
      ? req.query.empty.split(',').map(s => s.trim()).filter(Boolean)
      : []
    const sortKey = req.query.sortKey || undefined
    const sortDir = req.query.sortDir === 'desc' ? 'desc' : 'asc'
    // Filter/sort across the full library so totals and page counts match the
    // filtered result set rather than a single page.
    const all = getAllTracks(db).map(trackToApiRow)
    const { rows, total } = applyTrackQuery(all, { filters, exact, emptyOnly, sortKey, sortDir, limit, offset })
    return { libraryPath: config.libraryPath, tracks: rows, total, limit, offset }
  })

  app.get('/api/library/tree', async () => {
    const db = getDb()
    return getLibraryTree(db)
  })

  // --- Library album list (health rollup) ---
  app.get<{ Querystring: { unhealthy?: string } }>('/api/library/albums', async (req, reply) => {
    const config = await readConfig()
    const db = getDb()
    if (req.query.unhealthy === '1') {
      const rows = getUnhealthyAlbums(db)
      return { albums: rows, total: rows.length }
    }
    // Full album list: group all tracks by albumartist + album
    const rows = getAllTracks(db)
    const byAlbum = new Map<string, {
      albumartist: string; album: string; date: string | null; genre: string | null;
      health_score: number; n_tracks: number; missing_cover: number;
      missing_duration: number; missing_genre: number; missing_tracknumber: number;
      missing_discnumber: number
    }>()
    for (const row of rows) {
      const key = `${row.albumartist || row.artist}\u0000${row.album || 'Unknown Album'}`
      const existing = byAlbum.get(key)
      const hasCover = row.has_cover_art === 1
      const score = computeHealth(row.tags_json, hasCover, config.tagSettings ?? {})
      if (!existing) {
        byAlbum.set(key, {
          albumartist: row.albumartist || row.artist || 'Unknown Artist',
          album: row.album || 'Unknown Album',
          date: row.date ?? null,
          genre: row.genre ?? null,
          health_score: score,
          n_tracks: 1,
          missing_cover: hasCover ? 0 : 1,
          missing_duration: row.duration == null ? 1 : 0,
          missing_genre: row.genre == null ? 1 : 0,
          missing_tracknumber: row.tracknumber == null ? 1 : 0,
          missing_discnumber: row.discnumber == null ? 1 : 0,
        })
      } else {
        existing.n_tracks++
        existing.health_score = Math.min(existing.health_score, score)
        if (!hasCover) existing.missing_cover++
        if (row.duration == null) existing.missing_duration++
        if (row.genre == null) existing.missing_genre++
        if (row.tracknumber == null) existing.missing_tracknumber++
        if (row.discnumber == null) existing.missing_discnumber++
      }
    }
    return { albums: [...byAlbum.values()].sort((a, b) => a.health_score - b.health_score), total: byAlbum.size }
  })

  app.get('/api/library/path-review', async () => ({ results: reviewLibraryPaths(await readConfig()) }))
  app.post<{ Body: { moves: Array<{ path: string; destination: string }> } }>('/api/library/path-review', async (req, reply) => {
    const moves = req.body?.moves
    if (!Array.isArray(moves) || !moves.length || moves.some(m => !m || typeof m.path !== 'string' || typeof m.destination !== 'string') ||
        new Set(moves.map(m => m.path)).size !== moves.length) {
      reply.code(400); return { error: 'moves must contain unique paths and reviewed destinations' }
    }
    const results = await organizeLibrary(moves, await readConfig())
    for (const r of results) {
      if (r.error) log.error('organize', `Not renamed: ${r.error}`, { path: r.path, details: { destination: moves.find(m => m.path === r.path)?.destination } })
      else log.info('organize', 'Renamed', { path: r.destination ?? r.path, details: { from: r.path } })
    }
    return { results }
  })

  // Compare the database snapshot with the tags on disk; repair is explicit.
  app.post<{ Body: { paths?: string[]; repair?: boolean } }>('/api/library/audit-tags', async (req, reply) => {
    const { paths, repair = false } = req.body ?? {}
    if (paths !== undefined && (!Array.isArray(paths) || paths.some(p => typeof p !== 'string'))) {
      reply.code(400); return { error: 'paths must be an array of strings' }
    }
    if (repair && !paths?.length) {
      reply.code(400); return { error: 'paths required for repair' }
    }
    return { results: await auditTags(paths ? [...new Set(paths)] : undefined, repair) }
  })

  // --- Library refetch albums (targeted MB + cover art, no fingerprint) ---
  app.post<{ Body: { paths: string[]; dryRun?: boolean; minScore?: number } }>('/api/library/refetch-albums', async (req, reply) => {
    const { paths, dryRun = false, minScore } = req.body
    if (!paths?.length) { reply.code(400); return { error: 'paths required' } }
    if (minScore !== undefined && (!Number.isFinite(minScore) || minScore < 0 || minScore >= 100)) {
      reply.code(400); return { error: 'minScore must be at least 0 and less than 100' }
    }

    reply.hijack()
    const raw = reply.raw
    raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
    })

    const send = (event: RefetchEvent) => {
      if (!raw.writableEnded) raw.write(`data: ${JSON.stringify(event)}\n\n`)
    }

    const sendAndLog = (event: RefetchEvent) => {
      if ('phase' in event && event.phase === 'album' && (event.status === 'skipped' || event.status === 'error')) {
        log[event.status === 'error' ? 'error' : 'warn']('refetch', `${event.album || 'Album'} ${event.status === 'error' ? 'failed' : 'skipped'}${event.message ? `: ${event.message}` : ''}`, { path: event.path || null })
      } else if ('phase' in event && event.phase === 'done' && !dryRun) {
        log.info('refetch', `${event.albumartist} - ${event.album}: ${event.nWritten} written, ${event.nSkipped} skipped`, { path: path.dirname(event.paths[0] ?? event.path) })
      }
      send(event)
    }
    try {
      const config = await readConfig()
      await refetchAlbums(paths, config, sendAndLog, dryRun, minScore)
    } catch (err: unknown) {
      sendAndLog({ path: '', phase: 'album', album: '', status: 'error', message: (err as Error).message })
    } finally {
      if (!raw.writableEnded) raw.end()
    }
  })

  // --- Library Fix (run pipeline on existing library files, no promote) ---

  app.post<{ Body: { paths: string[] } }>('/api/library/fix', async (req, reply) => {
    const { paths } = req.body
    if (!paths?.length) { reply.code(400); return { error: 'paths required' } }

    reply.hijack()
    const raw = reply.raw
    raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
    })

    const send = (event: ProcessEvent) => {
      if (!raw.writableEnded) raw.write(`data: ${JSON.stringify(event)}\n\n`)
    }

    log.info('fix', `Fix started for ${paths.length} file(s)`, { path: path.dirname(paths[0]) })
    const outcomes = { done: 0, review: 0, failed: 0 }
    const countAndSend = (event: ProcessEvent) => {
      if ('phase' in event) {
        if (event.phase === 'done') outcomes.done++
        else if (event.phase === 'needs-review') outcomes.review++
        else if (event.phase === 'error') outcomes.failed++
      }
      send(event)
    }
    try {
      const config = await readConfig()
      await processFiles(paths, config, countAndSend)

      await refreshFixedTracks(paths)
      const summary = `Fix finished: ${outcomes.done} done, ${outcomes.review} need review, ${outcomes.failed} failed`
      if (outcomes.failed) log.warn('fix', summary, { path: path.dirname(paths[0]) })
      else log.info('fix', summary, { path: path.dirname(paths[0]) })
    } catch (err: unknown) {
      log.error('fix', `Fix stopped: ${(err as Error).message}`, { details: errorDetails(err) })
      send({ path: '', phase: 'error', error: (err as Error).message })
    } finally {
      if (!raw.writableEnded) raw.end()
    }
  })

  // Recompute health scores for all library tracks from stored tags_json + has_cover_art
  app.post('/api/library/recompute-health', async () => {
    const config = await readConfig()
    const ts = config.tagSettings ?? {}
    const db = getDb()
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
    log.info('library', `Health recomputed for ${updated} track(s)`)
    return { updated }
  })

  // Health breakdown: per-mandatory-tag missing counts for a set of paths
  app.post<{ Body: { paths: string[] } }>('/api/library/health-issues', async (req) => {
    const { paths } = req.body
    const config = await readConfig()
    const ts = config.tagSettings ?? {}
    const mandatory = Object.entries(ts)
      .filter(([, v]) => v === 'mandatory')
      .map(([k]) => k)
    if (mandatory.length === 0) return { issues: [], total: 0 }

    const db = getDb()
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

  // Sweep: remove 'ignored' tags from all library files on-demand (SSE progress stream)
  app.post('/api/library/remove-ignored-tags', async (req, reply) => {
    const config = await readConfig()
    const ts = config.tagSettings ?? {}
    const ignoredKeys = Object.entries(ts)
      .filter(([k, v]) => v === 'ignored' && k !== 'cover_art')
      .map(([k]) => k)

    if (ignoredKeys.length === 0) {
      return { removed: 0, message: 'No ignored tags configured' }
    }

    reply.hijack()
    const raw = reply.raw
    raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
    })

    const send = (data: unknown) => {
      if (!raw.writableEnded) raw.write(`data: ${JSON.stringify(data)}\n\n`)
    }

    try {
      await removeIgnoredTags(getAllTracks(getDb()).map(r => r.path), ignoredKeys, (done, total, p) => send({ done, total, path: p }))
    } catch (err) {
      log.error('tags', `Removing ignored tags stopped: ${(err as Error).message}`, { details: errorDetails(err) })
    } finally {
      if (!raw.writableEnded) raw.end()
    }
  })

  app.post<{ Body: { paths: string[] } }>('/api/library/delete', async (req, reply) => {
    const { paths: filePaths } = req.body
    if (!filePaths?.length) { reply.code(400); return { error: 'paths required' } }

    const config = await readConfig()
    const { deleted, errors } = await deleteLibraryFiles(filePaths, config, getDb())
    if (deleted.length) log.info('library', `Deleted ${deleted.length} file(s)`, { details: { files: deleted } })
    for (const e of errors) log.error('library', `Not deleted: ${e.error}`, { path: e.path })

    if (errors.length > 0 && deleted.length === 0) {
      reply.code(500)
      return { error: errors[0].error, errors }
    }
    return { deleted, errors }
  })

  // Background AcoustID queue poller — checks pending submissions every 15 minutes,
  // writes acoustid_id tags once imported, drops entries older than 24 hours.
  const ACOUSTID_POLL_INTERVAL = 15 * 60 * 1000
  const ACOUSTID_BATCH_SIZE = 10

  async function pollAcoustIDQueue() {
    const db = getDb()
    const removed = removeStaleSubmissions(db)
    if (removed > 0) log.info('acoustid', `Dropped ${removed} AcoustID submission(s) still pending after 24 hours`)

    const pending = getPendingSubmissions(db)
    if (pending.length === 0) return
    log.debug('acoustid', `Checking ${pending.length} pending AcoustID submission(s)`)

    for (let i = 0; i < pending.length; i += ACOUSTID_BATCH_SIZE) {
      const batch = pending.slice(i, i + ACOUSTID_BATCH_SIZE)
      const batchIds = batch.map(r => r.submission_id)
      try {
        const statuses = await getSubmissionStatus(batchIds, ACOUSTID_APP_KEY)
        updateSubmissionsChecked(db, batchIds)

        const resolved: number[] = []
        for (const status of statuses) {
          const row = batch.find(r => r.submission_id === status.id)
          if (!row) continue
          if (status.status === 'imported' && status.acoustidId) {
            try {
              const driver = driverFor(row.path)
              const tags = await driver.readTags(row.path).catch(() => ({}) as Record<string, string>)
              await driver.writeTags(row.path, { ...(tags as Record<string, string>), acoustid_id: status.acoustidId })
              await rescanFile(row.path, driver)
              log.info('acoustid', 'AcoustID ID written', { path: row.path, details: { acoustidId: status.acoustidId } })
            } catch (err) {
              log.warn('acoustid', `Could not write the AcoustID tag: ${(err as Error).message}`, { path: row.path })
            }
            resolved.push(status.id)
          } else if (status.status === 'error') {
            log.warn('acoustid', 'AcoustID rejected the fingerprint submission; removed from the queue', { path: row.path, details: { submission: status.id } })
            resolved.push(status.id)
          }
        }
        if (resolved.length > 0) resolveSubmissions(db, resolved)
      } catch (err) {
        log.warn('acoustid', `AcoustID submission status check failed: ${(err as Error).message}`)
      }
    }
  }

  setInterval(
    () => pollAcoustIDQueue().catch(err => log.warn('acoustid', `AcoustID queue check failed: ${err.message}`, { details: errorDetails(err) })),
    ACOUSTID_POLL_INTERVAL
  )
  // Check once 30s after startup to pick up any submissions from a previous session
  setTimeout(
    () => pollAcoustIDQueue().catch(err => log.warn('acoustid', `AcoustID queue check failed: ${err.message}`, { details: errorDetails(err) })),
    30_000
  )

  startInboxWatcher(
    readConfig,
    async (paths, cfg) => {
      const job = startBatchJob(paths, cfg, { replaygain: true, promote: !!cfg.libraryPath })
      await waitForBatchJob(job.id)
    },
    (msg, err, p) => log.warn('watcher', `${msg}: ${err}`, { path: p ?? null }),
    paths => log.info('watcher', `${paths.length} new file(s) in the inbox; starting a job`, { path: paths.length ? path.dirname(paths[0]) : null, details: { files: paths } }),
    (watching, inboxPath) => log.info('watcher', watching ? 'Watching the inbox for new files' : 'Stopped watching the inbox', { path: inboxPath }),
  )

  await app.listen({ port: PORT, host: '0.0.0.0' })
}

start().catch(err => {
  console.error(err)
  process.exit(1)
})
