// Cover art: embedded and folder images, the Cover Art Archive (front cover,
// a release's images, one image), embedding and removing art, an album's art
// track by track, and saving or deleting folder images.
import type { FastifyPluginAsync } from 'fastify'
import fs from 'fs/promises'
import path from 'path'
import { createHash } from 'crypto'
import {
  UnreadableArtError, readEmbeddedPictureTypes, hasPictureOfType,
  extractAllArt, readAllArt, listFolderImages, listArtSubfolders, findFolderCover, isDiscFolderName, removeEmbeddedArt, addEmbeddedArt,
  pictureTypeLabel, IMAGE_EXTS,
} from '../art.js'
import { imageInfo } from '../imageInfo.js'
import { coverSizeSuffix, type fetchCoverArt, type fetchCoverImage, type listCoverArt, type CoverArtListing } from '../pipeline/coverart.js'
import { exactArtSource, fetchExactArt, type ExactArt } from '../pipeline/exactArt.js'
import { artworkUrlShape, type ITunesClient, type ITunesAlbum } from '../pipeline/itunes.js'
import { withoutEdition } from '../albumTitle.js'
import { m4aArtProblem } from '../drivers/M4aDriver.js'
import { getTrackByPath } from '../db.js'
import { refreshFolderCovers } from '../scanner.js'
import { replaceViaWorkFile } from '../workFile.js'
import { HttpError } from '../httpError.js'
import type { CoreDeps, TagIoDeps } from './types.js'
import type { MusicBrainzRouteDeps } from './musicbrainz.js'
import { object, digits, pathList, optionalPathList, pathString, requiredString, shortString } from './schemas.js'
import { startJob } from '../jobs.js'
import { uncancellable } from '../cancel.js'
import { conflictReply } from './sse.js'

export interface ArtRouteDeps extends CoreDeps, Pick<TagIoDeps, 'rescanFile'>, Pick<MusicBrainzRouteDeps, 'musicbrainz' | 'credentials'> {
  /** Downloads a front cover from the Cover Art Archive. */
  fetchCoverArt: typeof fetchCoverArt
  /** A release's (or release group's) images on the Cover Art Archive. */
  listCoverArt: typeof listCoverArt
  /** One image of a release from the Cover Art Archive. */
  fetchCoverImage: typeof fetchCoverImage
  /** Apple's iTunes Search API (used only when the itunesArt setting is on). */
  itunes: Pick<ITunesClient, 'lookupUpc' | 'search' | 'fetchArtwork'>
}

/** Whether a picture type counts as the wanted one: for the front cover, by the rule health uses. */

const EXT_BY_MIME: Record<string, string> = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif', 'image/bmp': '.bmp' }

/** The folder image name for the setting (cover.jpg) with the image's own extension. */
export function folderArtName(setting: string, mimeType: string | undefined): string {
  const base = path.basename(setting || 'cover.jpg')
  const stem = path.basename(base, path.extname(base)) || 'cover'
  return stem + (EXT_BY_MIME[(mimeType ?? '').toLowerCase()] ?? (path.extname(base) || '.jpg'))
}

const sizeSuffix = (size?: string) => size === 'original' || size === undefined ? '' : `-${size}` as '-250' | '-500' | '-1200'

const ART_BODY_LIMIT = 20 * 1024 * 1024 // 20 MB for base64-encoded image uploads
/** Base64 image data, with or without a data: URL prefix. */
const imageData = { type: 'string', maxLength: ART_BODY_LIMIT } as const
/** ID3 / FLAC picture types are 0 to 20; 3 is the front cover. */
const pictureType = { type: 'integer', minimum: 0, maximum: 20 } as const
const mbid = { type: 'string', minLength: 1, maxLength: 100 } as const
const caaSize = { type: 'string', enum: ['original', '1200', '500', '250'] } as const
const barcode = { type: 'string', pattern: '^[0-9]{8,14}$' } as const
/** Where an embedded or saved image came from, for the event log. */
const artSource = object({
  kind: { type: 'string', enum: ['caa', 'itunes', 'url', 'file', 'track', 'upload'] },
  url: { type: 'string', maxLength: 2000 },
}, ['kind'])

/** At most this many releases found by search are looked up on the Cover Art Archive. */
const MAX_SEARCH_LOOKUPS = 8

/** An art job refreshes the index rows of the files it wrote this many at a time. */
const REFRESH_BATCH = 10

/**
 * Search results in the order the art step shows them: the album's track
 * count and year first, then MusicBrainz's score. Stable otherwise.
 */
export function rankArtSearch<T extends { date: string; totalTracks: number; score: number }>(releases: T[], year?: string, trackCount?: number): T[] {
  const fit = (r: T) => (trackCount && r.totalTracks === trackCount ? 2 : 0) + (year && r.date.slice(0, 4) === year.slice(0, 4) ? 1 : 0)
  return releases.map((r, i) => ({ r, i })).sort((a, b) => fit(b.r) - fit(a.r) || b.r.score - a.r.score || a.i - b.i).map(x => x.r)
}

/** Logs a cover art change made to several files, and fails the request if any file failed. */
function artOutcome(deps: CoreDeps, action: string, paths: string[], results: PromiseSettledResult<unknown>[], extra?: Record<string, unknown>): void {
  const done = paths.filter((_, i) => results[i].status === 'fulfilled')
  const failed = paths.flatMap((p, i) => {
    const r = results[i]
    return r.status === 'rejected' ? [{ path: p, error: (r.reason as Error)?.message ?? String(r.reason) }] : []
  })
  if (done.length) deps.log.info('art', `${action}: ${done.length} file(s)`, { path: done.length === 1 ? done[0] : path.dirname(done[0]), details: { files: done, ...extra } })
  if (failed.length) {
    throw new HttpError(500, `Failed for ${failed.length} track(s): ${failed[0].error}`, { source: 'art', path: failed[0].path, details: { failed } })
  }
}

/** The folder that holds all of these (absolute paths). */
function commonFolder(dirs: string[]): string {
  let common = dirs[0].split(path.sep)
  for (const d of dirs.slice(1)) {
    const parts = d.split(path.sep)
    let i = 0
    while (i < common.length && i < parts.length && common[i] === parts[i]) i++
    common = common.slice(0, i)
  }
  return common.join(path.sep) || path.sep
}

const HEADER_BYTES = 256 * 1024
const MAX_IMAGE_READ = 32 * 1024 * 1024

/** An image file's format and pixel size from its header; the whole file only when the header is further in (a JPEG with large metadata). */
async function readImageHeader(filePath: string, size: number) {
  let handle: fs.FileHandle | null = null
  try {
    handle = await fs.open(filePath, 'r')
    const head = Buffer.alloc(Math.min(size, HEADER_BYTES))
    await handle.read(head, 0, head.length, 0)
    const found = imageInfo(head)
    if (found || size <= HEADER_BYTES || size > MAX_IMAGE_READ) return found
    const all = Buffer.alloc(size)
    await handle.read(all, 0, size, 0)
    return imageInfo(all)
  } catch {
    return null
  } finally {
    await handle?.close()
  }
}

export const artRoutes: FastifyPluginAsync<ArtRouteDeps> = async (app, deps) => {
  const guardPath = (...paths: unknown[]) => deps.guardPaths(paths)
  const albumOf = (filePath: string) => getTrackByPath(deps.db(), filePath)?.album ?? null

  /** Brings the index rows of these files (library tracks) up to date after an art write. */
  const refreshIndexed = async (paths: string[]) => {
    for (const p of paths) {
      if (!getTrackByPath(deps.db(), p)) continue
      try { await deps.rescanFile(p) } catch (err) {
        deps.log.warn('art', `Library entry not refreshed: ${(err as Error).message}`, { path: p })
      }
    }
  }

  /** The release's barcode on MusicBrainz, or null (also when MusicBrainz can't be reached). */
  const releaseBarcode = async (releaseId: string): Promise<string | null> => {
    try {
      const b = (await deps.musicbrainz.getRelease(releaseId, await deps.credentials())).barcode
      return b && /^[0-9]{8,14}$/.test(b) ? b : null
    } catch (err) {
      deps.log.debug('art', `No barcode for release ${releaseId}: ${(err as Error).message}`)
      return null
    }
  }

  /**
   * Splits the results of onlyMissing embeds: written, skipped (had one), and
   * unreadable (pictures could not be read, so left alone and reported).
   * Other failures are left in the results for artOutcome.
   */
  const sortEmbeds = (paths: string[], results: PromiseSettledResult<'added' | 'skipped'>[]) => {
    const added: string[] = [], skipped: string[] = [], unreadable: Array<{ path: string; error: string }> = []
    const writes: Array<{ path: string; result: PromiseSettledResult<unknown> }> = []
    paths.forEach((p, i) => {
      const r = results[i]
      if (r.status === 'rejected' && r.reason instanceof UnreadableArtError) unreadable.push({ path: p, error: r.reason.message })
      else if (r.status === 'fulfilled' && r.value === 'skipped') skipped.push(p)
      else {
        if (r.status === 'fulfilled') added.push(p)
        writes.push({ path: p, result: r })
      }
    })
    for (const u of unreadable) deps.log.warn('art', u.error, { path: u.path })
    return { added, skipped, unreadable, writes }
  }

  app.get<{ Querystring: { path: string; index?: string } }>('/api/art', {
    schema: { querystring: object({ path: pathString, index: digits }, ['path']) },
  }, async (req, reply) => {
    const { path: filePath, index: indexStr } = req.query
    await guardPath(filePath)

    const ext = path.extname(filePath).toLowerCase()
    const hasIndex = indexStr !== undefined
    const index = hasIndex ? parseInt(indexStr!) : -1

    let result: { data: Buffer; mimeType: string } | null = null
    if (!IMAGE_EXTS.has(ext)) {
      const all = await extractAllArt(filePath, (await deps.config()).bins)
      result = hasIndex ? (all[index] ?? null) : (all.find(a => a.pictureType === 3) ?? all[0] ?? null)
    }

    if (!result && !hasIndex) {
      const cover = await findFolderCover(path.dirname(filePath), albumOf(filePath))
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

  app.get<{ Querystring: { folder: string; sampleTrack?: string } }>('/api/art/list', {
    schema: { querystring: object({ folder: pathString, sampleTrack: { ...pathString, minLength: 0 } }, ['folder']) },
  }, async req => {
    const { folder, sampleTrack } = req.query
    await guardPath(folder, ...(sampleTrack ? [sampleTrack] : []))

    const embedded: Array<{
      index: number; mimeType: string; pictureType: number
      pictureTypeLabel: string; size: number; url: string
    }> = []

    if (sampleTrack) {
      const images = await extractAllArt(sampleTrack, (await deps.config()).bins)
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

    const folderFiles = await listFolderImages(folder, sampleTrack ? albumOf(sampleTrack) : null)
    return {
      embedded,
      folderFiles: folderFiles.map(f => ({
        filePath: f.filePath,
        name: f.name,
        mimeType: f.mimeType,
        cover: f.cover,
        url: `/api/art/file?path=${encodeURIComponent(f.filePath)}`,
      })),
    }
  })

  // Every image the tracks have, read only (the Artwork panel): their
  // embedded pictures, one entry per picture type, description and image
  // with the tracks that carry it; the images in their folders and art
  // subfolders (Scans...), the folder cover marked; the tracks whose
  // pictures could not be read. Each track's pictures are read once.
  app.post<{ Body: { trackPaths: string[] } }>('/api/art/inventory', {
    schema: { body: object({ trackPaths: pathList }, ['trackPaths']) },
  }, async req => {
    const trackPaths = [...new Set(req.body.trackPaths)]
    await deps.guardPaths(trackPaths)
    const config = await deps.config()
    type Embedded = {
      key: string; pictureType: number; pictureTypeLabel: string; description: string
      mimeType: string; size: number; width: number | null; height: number | null
      url: string; paths: string[]; count: number
    }
    const groups = new Map<string, Embedded>()
    const unreadable: Array<{ path: string; error: string }> = []
    const read = async (p: string) => {
      let pictures
      try { pictures = await readAllArt(p, config.bins) } catch (err) {
        unreadable.push({ path: p, error: (err as Error).message })
        return
      }
      pictures.forEach((img, index) => {
        const description = img.description ?? ''
        const hash = createHash('sha1').update(img.data).digest('hex').slice(0, 16)
        const key = `${img.pictureType}:${hash}:${description}`
        let group = groups.get(key)
        if (!group) {
          const dims = imageInfo(img.data)
          group = {
            key, pictureType: img.pictureType, pictureTypeLabel: pictureTypeLabel(img.pictureType), description,
            mimeType: dims?.mimeType ?? img.mimeType, size: img.data.length, width: dims?.width ?? null, height: dims?.height ?? null,
            url: `/api/art?path=${encodeURIComponent(p)}&index=${index}`, paths: [], count: 0,
          }
          groups.set(key, group)
        }
        // A track with the same picture twice counts once
        if (!group.paths.includes(p)) { group.paths.push(p); group.count++ }
      })
    }
    // A few tracks at a time (M4A pictures are read by a tool)
    let next = 0
    await Promise.all(Array.from({ length: Math.min(4, trackPaths.length) }, async () => {
      while (next < trackPaths.length) await read(trackPaths[next++])
    }))
    const order = (p: string) => trackPaths.indexOf(p)
    const typeRank = (t: number) => t === 3 ? -1 : t === 0 ? 99 : t
    const embedded = [...groups.values()]
      .map(g => ({ ...g, paths: g.paths.sort((a, b) => order(a) - order(b)) }))
      .sort((a, b) => typeRank(a.pictureType) - typeRank(b.pictureType) || a.description.localeCompare(b.description) || b.count - a.count || order(a.paths[0]) - order(b.paths[0]))
    unreadable.sort((a, b) => order(a.path) - order(b.path))
    for (const u of unreadable) deps.log.warn('art', u.error, { path: u.path })

    // The tracks' folders (usually one), each with its art subfolders. When
    // every track is in a disc folder (CD1, Disc 2) of one parent, the
    // parent's images come first, named from the parent
    const trackDirs = [...new Set(trackPaths.map(p => path.dirname(p)))]
    const parents = new Set(trackDirs.map(d => path.dirname(d)))
    const discParent = parents.size === 1 && trackDirs.every(d => isDiscFolderName(path.basename(d))) ? [...parents][0] : null
    const dirs = discParent ? [discParent, ...trackDirs] : trackDirs
    const base = discParent ?? (dirs.length === 1 ? dirs[0] : commonFolder(dirs))
    const folder = []
    for (const dir of dirs) {
      const album = albumOf(trackPaths.find(p => path.dirname(p) === dir) ?? trackPaths[0])
      const cover = await findFolderCover(dir, album)
      const images = [
        ...await listFolderImages(dir, album),
        ...(await Promise.all((await listArtSubfolders(dir)).map(sub => listFolderImages(sub)))).flat(),
      ]
      for (const f of images) {
        const stat = await fs.stat(f.filePath).catch(() => null)
        if (!stat) continue
        const dims = await readImageHeader(f.filePath, stat.size)
        folder.push({
          name: path.relative(base, f.filePath).split(path.sep).join('/'), filePath: f.filePath,
          mimeType: dims?.mimeType ?? f.mimeType, size: stat.size, width: dims?.width ?? null, height: dims?.height ?? null,
          isCover: cover?.filePath === f.filePath,
          url: `/api/art/file?path=${encodeURIComponent(f.filePath)}`,
        })
      }
    }
    return { total: trackPaths.length, embedded, folder, folderImageCountsAsCover: config.folderImageCountsAsCover, unreadable }
  })

  // Embeds an image in tracks as one picture type, replacing pictures of that
  // type. onlyMissing: only the tracks without one (the others are skipped).
  app.post<{
    Body: { trackPaths: string[]; data?: string; fromFilePath?: string; mimeType: string; pictureType?: number; onlyMissing?: boolean; source?: { kind: string; url?: string } }
  }>('/api/art/embed', {
    bodyLimit: ART_BODY_LIMIT,
    schema: {
      body: object({ trackPaths: pathList, data: imageData, fromFilePath: pathString, mimeType: requiredString, pictureType, onlyMissing: { type: 'boolean' }, source: artSource }, ['trackPaths', 'mimeType']),
    },
  }, async (req, reply) => {
    const { data, fromFilePath, mimeType, pictureType = 3, onlyMissing = false, source } = req.body
    let { trackPaths } = req.body
    if (!data && !fromFilePath) return reply.code(400).send({ error: 'data or fromFilePath required' })
    await deps.guardPaths(trackPaths)
    if (fromFilePath) await guardPath(fromFilePath)

    const config = await deps.config()
    let image: Buffer
    if (fromFilePath) {
      image = await fs.readFile(fromFilePath)
    } else {
      const base64 = data!.replace(/^data:[^;]+;base64,/, '')
      image = Buffer.from(base64, 'base64')
    }

    const results = await Promise.allSettled(
      trackPaths.map(p => addEmbeddedArt(p, image, mimeType, pictureType, config.bins, { onlyMissing }))
    )
    const { added, skipped, unreadable, writes } = sortEmbeds(trackPaths, results)
    await refreshIndexed(added)
    artOutcome(deps, 'Cover art embedded', writes.map(w => w.path), writes.map(w => w.result), source ? { source } : undefined)
    return unreadable.length ? { embedded: added, skipped, unreadable } : { embedded: added, skipped }
  })

  const logWritten = (action: string, files: string[], extra?: Record<string, unknown>) => {
    if (files.length) deps.log.info('art', `${action}: ${files.length} file(s)`, { path: files.length === 1 ? files[0] : path.dirname(files[0]), details: { files, ...extra } })
  }

  /**
   * Runs `write` on each file in turn as a write job (so a job already
   * writing these files makes this a 409). Each file is announced before it
   * is written ({ type: 'file', path }), then its outcome ({ type: 'result' }).
   * A cancel stops between files. Written files are refreshed in the index
   * in batches, and the rest when the job ends, cancelled or not; then
   * `logDone` logs what was done.
   */
  const startArtJob = <R extends { failed: Array<{ path: string; error: string }> }>(
    label: string, paths: string[], result: R,
    write: (p: string) => Promise<{ outcome: string; written: boolean; error?: string }>, logDone: () => void,
  ) => startJob({ kind: 'art', label, paths, access: 'write', unit: 'files' }, async job => {
    job.progress(0, paths.length)
    job.report(result)
    let toRefresh: string[] = []
    const flush = async () => { const batch = toRefresh; toRefresh = []; await uncancellable(() => refreshIndexed(batch)) }
    try {
      for (const [i, p] of paths.entries()) {
        if (job.signal.aborted) break
        job.emit({ type: 'file', path: p, index: i })
        const r = await write(p)
        if (r.written) toRefresh.push(p)
        job.emit({ type: 'result', path: p, outcome: r.outcome, ...(r.error ? { error: r.error } : {}) })
        job.progress(i + 1)
        job.report(result)
        if (toRefresh.length >= REFRESH_BATCH) await flush()
      }
    } finally {
      await flush()
      logDone()
    }
    if (result.failed.length) job.warn(`${result.failed.length} file${result.failed.length === 1 ? '' : 's'} failed: ${result.failed[0].error}`)
    return result
  })

  // Embeds one image into many tracks as a job: the image comes once (data
  // or a folder image), then the files are written one at a time. 202 with
  // { jobId, job }; the job's result is { embedded, skipped, unreadable,
  // failed }. onlyMissing: tracks that have a picture of the type are skipped,
  // except those listed in replace (reviewed by the user).
  app.post<{
    Body: { trackPaths: string[]; data?: string; fromFilePath?: string; mimeType: string; pictureType?: number; onlyMissing?: boolean; replace?: string[]; source?: { kind: string; url?: string } }
  }>('/api/art/embed-job', {
    bodyLimit: ART_BODY_LIMIT,
    schema: {
      body: object({
        trackPaths: pathList, data: imageData, fromFilePath: pathString, mimeType: requiredString, pictureType,
        onlyMissing: { type: 'boolean' }, replace: optionalPathList, source: artSource,
      }, ['trackPaths', 'mimeType']),
    },
  }, async (req, reply) => {
    const { data, fromFilePath, mimeType, pictureType = 3, onlyMissing = false, source } = req.body
    const trackPaths = [...new Set(req.body.trackPaths)]
    const replace = new Set(req.body.replace ?? [])
    if (!data && !fromFilePath) return reply.code(400).send({ error: 'data or fromFilePath required' })
    const listed = new Set(trackPaths)
    if ([...replace].some(p => !listed.has(p))) return reply.code(400).send({ error: 'replace must list only paths in trackPaths' })
    await deps.guardPaths(trackPaths)
    if (fromFilePath) await guardPath(fromFilePath)
    const image = fromFilePath ? await fs.readFile(fromFilePath) : Buffer.from(data!.replace(/^data:[^;]+;base64,/, ''), 'base64')
    if (!imageInfo(image)) return reply.code(400).send({ error: 'The image is not an image Graffiti can embed (JPEG, PNG, GIF, BMP or WebP)' })
    const config = await deps.config()
    const what = pictureTypeLabel(pictureType).toLowerCase()
    const result = { embedded: [] as string[], skipped: [] as string[], unreadable: [] as Array<{ path: string; error: string }>, failed: [] as Array<{ path: string; error: string }> }
    try {
      const { job } = startArtJob(`Embed the ${what} in ${trackPaths.length} track${trackPaths.length === 1 ? '' : 's'}`, trackPaths, result, async p => {
        try {
          const r = await addEmbeddedArt(p, image, mimeType, pictureType, config.bins, { onlyMissing: onlyMissing && !replace.has(p) })
          if (r === 'skipped') { result.skipped.push(p); return { outcome: 'skipped', written: false } }
          result.embedded.push(p)
          return { outcome: 'embedded', written: true }
        } catch (err) {
          const error = (err as Error).message
          if (err instanceof UnreadableArtError) {
            result.unreadable.push({ path: p, error })
            deps.log.warn('art', error, { path: p })
            return { outcome: 'unreadable', written: false, error }
          }
          result.failed.push({ path: p, error })
          deps.log.error('art', `Cover art not embedded: ${error}`, { path: p })
          return { outcome: 'failed', written: false, error }
        }
      }, () => logWritten('Cover art embedded', result.embedded, source ? { source } : undefined))
      reply.code(202)
      return { jobId: job.id, job }
    } catch (err) {
      return conflictReply(err, reply)
    }
  })

  // Removes every embedded picture from the tracks, as a job (see
  // /api/art/embed-job). The job's result is { removed, failed }.
  app.post<{ Body: { trackPaths: string[] } }>('/api/art/remove-job', {
    schema: { body: object({ trackPaths: pathList }, ['trackPaths']) },
  }, async (req, reply) => {
    const trackPaths = [...new Set(req.body.trackPaths)]
    await deps.guardPaths(trackPaths)
    const config = await deps.config()
    const result = { removed: [] as string[], failed: [] as Array<{ path: string; error: string }> }
    try {
      const { job } = startArtJob(`Remove embedded art from ${trackPaths.length} track${trackPaths.length === 1 ? '' : 's'}`, trackPaths, result, async p => {
        try {
          await removeEmbeddedArt(p, config.bins)
          result.removed.push(p)
          return { outcome: 'removed', written: true }
        } catch (err) {
          const error = (err as Error).message
          result.failed.push({ path: p, error })
          deps.log.error('art', `Cover art not removed: ${error}`, { path: p })
          return { outcome: 'failed', written: false, error }
        }
      }, () => logWritten('Cover art removed', result.removed))
      reply.code(202)
      return { jobId: job.id, job }
    } catch (err) {
      return conflictReply(err, reply)
    }
  })

  // An album's art, track by track, for one picture type: which tracks have
  // it, the different images they carry, the folder's images, and the tracks
  // whose format can't hold that type.
  app.post<{ Body: { trackPaths: string[]; pictureType?: number } }>('/api/art/album', {
    schema: { body: object({ trackPaths: pathList, pictureType }, ['trackPaths']) },
  }, async req => {
    const { trackPaths, pictureType: wantedType = 3 } = req.body
    await deps.guardPaths(trackPaths)
    const bins = (await deps.config()).bins
    const images = new Map<string, { key: string; mimeType: string; size: number; pictureType: number; pictureTypeLabel: string; url: string; paths: string[] }>()
    const tracks = []
    const unreadable: Array<{ path: string; error: string }> = []
    for (const p of trackPaths) {
      // Pictures that can't be read are not "no art": the step leaves the file alone
      try { await readEmbeddedPictureTypes(p, bins) } catch (err) {
        unreadable.push({ path: p, error: (err as Error).message })
        tracks.push({ path: p, has: null, image: null, format: path.extname(p).slice(1).toLowerCase(), unreadable: true })
        continue
      }
      const all = await extractAllArt(p, bins)
      const index = all.findIndex(a => hasPictureOfType([a.pictureType], wantedType, p))
      let key: string | null = null
      if (index !== -1) {
        const img = all[index]
        key = createHash('sha1').update(img.data).digest('hex').slice(0, 16)
        if (!images.has(key)) {
          images.set(key, {
            key, mimeType: img.mimeType, size: img.data.length, pictureType: img.pictureType,
            pictureTypeLabel: pictureTypeLabel(img.pictureType),
            url: `/api/art?path=${encodeURIComponent(p)}&index=${index}`, paths: [],
          })
        }
        images.get(key)!.paths.push(p)
      }
      tracks.push({ path: p, has: index !== -1, image: key, format: path.extname(p).slice(1).toLowerCase() })
    }
    const cannotHold = trackPaths.flatMap(p => {
      const reason = path.extname(p).toLowerCase() === '.m4a' ? m4aArtProblem(wantedType, 'image/jpeg') : null
      return reason ? [{ path: p, reason }] : []
    })
    const folder = path.dirname(trackPaths[0])
    const folderImages = (await listFolderImages(folder, albumOf(trackPaths[0]))).map(f => ({
      filePath: f.filePath, name: f.name, mimeType: f.mimeType, cover: f.cover,
      url: `/api/art/file?path=${encodeURIComponent(f.filePath)}`,
    }))
    return { tracks, images: [...images.values()], folder, folderImages, cannotHold, unreadable }
  })

  // After a reviewed match is accepted: the release's front cover goes into
  // the tracks that have none. Accepting is the confirmation the pipeline
  // waits for before it fetches art (shouldFetchCoverArt).
  // Only exact matches are used here: the release's own art on the Cover Art
  // Archive, then (with iTunes on) Apple's album with the release's barcode.
  // Keyword matches always need the user to pick.
  app.post<{ Body: { trackPaths: string[]; releaseId: string; releaseGroupId?: string; barcode?: string } }>('/api/art/fetch-missing', {
    schema: { body: object({ trackPaths: pathList, releaseId: mbid, releaseGroupId: mbid, barcode }, ['trackPaths', 'releaseId']) },
  }, async req => {
    const { trackPaths, releaseId, releaseGroupId } = req.body
    await deps.guardPaths(trackPaths)
    const config = await deps.config()
    if (config.fetchArtOnAccept === false) return { added: [], had: [], source: null, notFound: false, off: true }
    // A first look decides whether to download at all; the write checks again under the file's lock
    const looked = await Promise.allSettled(trackPaths.map(p => readEmbeddedPictureTypes(p, config.bins)))
    const had = trackPaths.filter((p, i) => { const r = looked[i]; return r.status === 'fulfilled' && hasPictureOfType(r.value, 3, p) })
    const unreadable = trackPaths.flatMap((p, i) => { const r = looked[i]; return r.status === 'rejected' ? [{ path: p, error: (r.reason as Error).message }] : [] })
    for (const u of unreadable) deps.log.warn('art', u.error, { path: u.path })
    const missing = trackPaths.filter((p, i) => looked[i].status === 'fulfilled' && !had.includes(p))
    const extra = unreadable.length ? { unreadable } : {}
    if (missing.length === 0) return { added: [], had, source: null, notFound: false, ...extra }
    let cover: ExactArt | null
    try {
      cover = await fetchExactArt({ releaseId, releaseGroupId }, config,
        { tag: req.body.barcode, release: () => releaseBarcode(releaseId) },
        { fetchCoverArt: deps.fetchCoverArt, itunes: deps.itunes, warn: message => deps.log.warn('art', message, { details: { releaseId } }) })
    } catch (e) {
      throw HttpError.wrap(e, 'art', { status: 502, message: 'Cover art download failed', details: { releaseId, releaseGroupId } })
    }
    if (!cover) return { added: [], had, source: null, notFound: true, ...extra }
    const results = await Promise.allSettled(missing.map(p => addEmbeddedArt(p, cover.data, cover.mimeType, 3, config.bins, { onlyMissing: true })))
    const sorted = sortEmbeds(missing, results)
    await refreshIndexed(sorted.added)
    artOutcome(deps, 'Cover art added for the accepted release', sorted.writes.map(w => w.path), sorted.writes.map(w => w.result),
      { source: exactArtSource(cover, releaseId) })
    const allUnreadable = [...unreadable, ...sorted.unreadable]
    return { added: sorted.added, had: [...had, ...sorted.skipped], source: cover.source, notFound: false, ...(allUnreadable.length ? { unreadable: allUnreadable } : {}) }
  })

  // The Cover Art Archive's images for a release. When the release has none,
  // the release group's (group=1 asks for them either way).
  app.get<{ Querystring: { releaseId?: string; releaseGroupId?: string; group?: string } }>('/api/art/candidates', {
    schema: { querystring: object({ releaseId: mbid, releaseGroupId: mbid, group: { type: 'string', enum: ['0', '1'] } }) },
  }, async (req, reply) => {
    const { releaseId, releaseGroupId, group } = req.query
    if (!releaseId && !releaseGroupId) return reply.code(400).send({ error: 'releaseId or releaseGroupId required' })
    const withUrls = (l: CoverArtListing | null) => l && l.images.length > 0
      ? { ...l, images: l.images.map(i => ({ ...i, thumbUrl: `/api/art/caa?release=${l.releaseId}&image=${i.imageId}&size=250` })) }
      : null
    try {
      const release = releaseId ? withUrls(await deps.listCoverArt('release', releaseId)) : null
      const releaseGroup = releaseGroupId && (!release || group === '1') ? withUrls(await deps.listCoverArt('release-group', releaseGroupId)) : null
      return { release, releaseGroup }
    } catch (e) {
      throw HttpError.wrap(e, 'art', { status: 502, message: 'Could not reach the Cover Art Archive', details: { releaseId, releaseGroupId } })
    }
  })

  // Art found by keywords, for tracks without a usable release ID: releases
  // found by artist and album (the MusicBrainz client's shared rate limit),
  // best fit first, each with its Cover Art Archive images, or its release
  // group's when it has none (artFrom; imageReleaseId is the release the
  // images belong to). Releases without art are left out. Nothing is written.
  app.post<{ Body: { artist?: string; album?: string; year?: string; trackCount?: number } }>('/api/art/search', {
    schema: { body: object({ artist: shortString, album: shortString, year: shortString, trackCount: { type: 'integer', minimum: 0, maximum: 10000 } }) },
  }, async (req, reply) => {
    const { artist, album, year, trackCount } = req.body
    if (!artist && !album) return reply.code(400).send({ error: 'artist or album required' })
    const first = await searchArt(artist ?? '', album ?? '', year, trackCount)
    // Nothing with art: try again without edition words, "The Singles (Boxset)" as "The Singles"
    const plain = album ? withoutEdition(album) : ''
    if (first.releases.length === 0 && plain && plain !== album) {
      const again = await searchArt(artist ?? '', plain, year, trackCount)
      return { ...again, searched: first.searched + again.searched, retriedAs: plain }
    }
    return first
  })

  /** Releases found by artist and album that have art, with their images (POST /api/art/search). */
  const searchArt = async (artist: string, album: string, year?: string, trackCount?: number) => {
    let found: Awaited<ReturnType<typeof deps.musicbrainz.searchReleases>>
    try {
      found = await deps.musicbrainz.searchReleases(artist, album, { limit: 25, creds: await deps.credentials() })
    } catch (e) {
      throw HttpError.wrap(e, 'art', { status: 502, message: 'MusicBrainz search failed', details: { artist, album } })
    }
    const releases = []
    const groupsSeen = new Set<string>()
    const list = async (kind: 'release' | 'release-group', id: string) => {
      try { return await deps.listCoverArt(kind, id) } catch (err) {
        deps.log.debug('art', `Cover Art Archive not reached for ${kind} ${id}: ${(err as Error).message}`)
        return null
      }
    }
    for (const r of rankArtSearch(found, year, trackCount).slice(0, MAX_SEARCH_LOOKUPS)) {
      // The release's own art; otherwise its release group's (once per group)
      let listing = await list('release', r.id)
      let artFrom: 'release' | 'release-group' = 'release'
      if (r.releaseGroupId) {
        if (listing?.images.length) groupsSeen.add(r.releaseGroupId)
        else if (!groupsSeen.has(r.releaseGroupId)) {
          groupsSeen.add(r.releaseGroupId)
          listing = await list('release-group', r.releaseGroupId)
          artFrom = 'release-group'
        }
      }
      if (!listing?.images.length) continue
      const imageReleaseId = listing.releaseId
      releases.push({
        id: r.id, title: r.title, artist: r.artist, date: r.date, country: r.country, format: r.format,
        totalTracks: r.totalTracks, releaseGroupId: r.releaseGroupId ?? null, disambiguation: r.disambiguation,
        artFrom, imageReleaseId,
        images: listing.images.map(i => ({ ...i, thumbUrl: `/api/art/caa?release=${imageReleaseId}&image=${i.imageId}&size=250` })),
      })
    }
    return { releases, searched: found.length }
  }

  // Apple iTunes candidates for the art step, when the itunesArt setting is
  // on: the album with the release's barcode (exact; the barcode tag, else
  // the release's on MusicBrainz), then albums found by artist and album
  // (candidates the user must pick). Images go through /api/art/itunes/image.
  app.post<{ Body: { artist?: string; album?: string; year?: string; trackCount?: number; barcode?: string; releaseId?: string } }>('/api/art/itunes', {
    schema: { body: object({ artist: shortString, album: shortString, year: shortString, trackCount: { type: 'integer', minimum: 0, maximum: 10000 }, barcode, releaseId: mbid }) },
  }, async req => {
    const config = await deps.config()
    if (!config.itunesArt) return { enabled: false, albums: [] }
    const { artist = '', album = '', year, trackCount, releaseId } = req.body
    const country = config.itunesCountry
    const view = (a: ITunesAlbum) => ({
      ...a, exact: a.match === 'upc',
      thumbUrl: `/api/art/itunes/image?url=${encodeURIComponent(a.artworkUrl100)}&size=thumb`,
    })
    try {
      const upc = req.body.barcode ?? (releaseId ? await releaseBarcode(releaseId) : null)
      const exact = upc ? await deps.itunes.lookupUpc(upc, country) : null
      const found = artist || album ? await deps.itunes.search(artist, album, country, { year, trackCount }) : []
      const albums = [...(exact ? [exact] : []), ...found.filter(a => a.collectionId !== exact?.collectionId)]
      return { enabled: true, country, albums: albums.map(view) }
    } catch (e) {
      throw HttpError.wrap(e, 'art', { status: 502, message: `Apple iTunes search failed: ${(e as Error).message}`, details: { artist, album } })
    }
  })

  // One iTunes artwork image, from Apple's image hosts only (checkArtworkUrl in the client).
  // size: the coverArtSize setting's sizes, with smaller ones as a fallback;
  // thumb is the 100 px original. X-Image-Size is the size that loaded.
  app.get<{ Querystring: { url: string; size: 'original' | '1200' | '500' | 'thumb' } }>('/api/art/itunes/image', {
    schema: { querystring: object({ url: { type: 'string', minLength: 1, maxLength: 2000 }, size: { type: 'string', enum: ['original', '1200', '500', 'thumb'] } }, ['url', 'size']) },
  }, async (req, reply) => {
    const { url, size } = req.query
    if (!(await deps.config()).itunesArt) return reply.code(404).send({ error: 'Apple iTunes is off in Settings' })
    // The client checks again, with the addresses the host resolves to, on every request and redirect
    try { artworkUrlShape(url) } catch (e) {
      return reply.code(400).send({ error: `Refused: ${(e as Error).message}` })
    }
    let img: Awaited<ReturnType<ITunesClient['fetchArtwork']>>
    try {
      img = await deps.itunes.fetchArtwork(url, size)
    } catch (e) {
      throw HttpError.wrap(e, 'art', { status: 502, message: 'Apple iTunes image download failed', details: { url } })
    }
    if (!img) return reply.code(404).send({ error: 'Apple iTunes has no image at this address' })
    reply.header('Cache-Control', 'public, max-age=86400')
    reply.header('X-Image-Size', String(img.size))
    reply.header('X-Source-Url', img.url)
    return reply.type(img.mimeType).send(img.data)
  })

  app.get<{ Querystring: { release: string; image: string; size?: string } }>('/api/art/caa', {
    schema: { querystring: object({ release: mbid, image: { type: 'string', pattern: '^[0-9]{1,20}$' }, size: caaSize }, ['release', 'image']) },
  }, async (req, reply) => {
    const { release, image, size } = req.query
    let img: Awaited<ReturnType<typeof fetchCoverImage>>
    try {
      img = await deps.fetchCoverImage(release, image, sizeSuffix(size))
    } catch (e) {
      throw HttpError.wrap(e, 'art', { status: 502, message: 'Cover art download failed', details: { release, image } })
    }
    if (!img) return reply.code(404).send({ error: 'No such image on the Cover Art Archive' })
    reply.header('Cache-Control', 'public, max-age=86400')
    return reply.type(img.mimeType).send(img.data)
  })

  app.get<{ Querystring: { releaseId?: string; releaseGroupId?: string; size?: string } }>('/api/art/fetch', {
    schema: { querystring: object({ releaseId: mbid, releaseGroupId: mbid, size: caaSize }) },
  }, async (req, reply) => {
    const { releaseId, releaseGroupId, size } = req.query
    if (!releaseId && !releaseGroupId) return reply.code(400).send({ error: 'releaseId or releaseGroupId required' })
    const sz = size === 'original' ? '' : size === '500' ? '-500' : size === '250' ? '-250' : '-1200'
    let cover: Awaited<ReturnType<typeof fetchCoverArt>>
    try {
      cover = await deps.fetchCoverArt({ releaseId, releaseGroupId }, sz)
    } catch (e) {
      throw HttpError.wrap(e, 'art', { status: 502, message: 'Cover art download failed', details: { releaseId, releaseGroupId } })
    }
    if (!cover) return reply.code(404).send({ error: 'No cover art found' })
    reply.header('X-Cover-Source', cover.source)
    return reply.type(cover.mimeType).send(cover.data)
  })

  app.delete<{ Body: { trackPaths: string[] } }>('/api/art/embed', {
    schema: { body: object({ trackPaths: pathList }, ['trackPaths']) },
  }, async (req, reply) => {
    const { trackPaths } = req.body
    await deps.guardPaths(trackPaths)
    const config = await deps.config()
    const results = await Promise.allSettled(
      trackPaths.map(p => removeEmbeddedArt(p, config.bins))
    )
    await refreshIndexed(trackPaths.filter((_, i) => results[i].status === 'fulfilled'))
    artOutcome(deps, 'Cover art removed', trackPaths, results)
    reply.code(204).send()
  })

  app.get<{ Querystring: { path: string } }>('/api/art/file', {
    schema: { querystring: object({ path: pathString }, ['path']) },
  }, async (req, reply) => {
    const { path: filePath } = req.query
    await guardPath(filePath)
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

  // Saves a folder image. Without a filename, the name is the folderArtFileName
  // setting with the image's extension. An existing file is only replaced
  // with replace: true (409 otherwise, so the user can be asked).
  app.post<{
    Body: { folder: string; filename?: string; data: string; mimeType?: string; replace?: boolean }
  }>('/api/art/file', {
    bodyLimit: ART_BODY_LIMIT,
    schema: {
      body: object({ folder: pathString, filename: { type: 'string', minLength: 1, maxLength: 255 }, data: { ...imageData, minLength: 1 }, mimeType: shortString, replace: { type: 'boolean' } }, ['folder', 'data']),
    },
  }, async (req, reply) => {
    const { folder, filename, data, mimeType, replace = false } = req.body
    const safeName = filename ? path.basename(filename) : folderArtName((await deps.config()).folderArtFileName, mimeType ?? data.match(/^data:([^;]+);base64,/)?.[1])
    if (!safeName) return reply.code(400).send({ error: 'invalid filename' })
    if (!IMAGE_EXTS.has(path.extname(safeName).toLowerCase())) return reply.code(400).send({ error: `Folder images must be ${[...IMAGE_EXTS].join(', ')} files` })
    const base64 = data.replace(/^data:[^;]+;base64,/, '')
    const filePath = path.join(folder, safeName)
    await guardPath(filePath)
    const bytes = Buffer.from(base64, 'base64')
    try {
      if (replace) await replaceViaWorkFile(filePath, work => fs.writeFile(work, bytes)).catch(async err => {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
        await fs.writeFile(filePath, bytes, { flag: 'wx' })
      })
      else await fs.writeFile(filePath, bytes, { flag: 'wx' })
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
        return reply.code(409).send({ error: `${safeName} already exists in this folder`, exists: true, filePath, name: safeName })
      }
      throw HttpError.wrap(err, 'art', { message: 'Image not saved', path: filePath })
    }
    await refreshFolderCovers(folder)
    deps.log.info('art', replace ? 'Image replaced' : 'Image saved', { path: filePath })
    reply.code(201).send({ filePath, name: safeName })
  })

  app.delete<{ Body: { filePath: string } }>('/api/art/file', {
    schema: { body: object({ filePath: pathString }, ['filePath']) },
  }, async (req, reply) => {
    const { filePath } = req.body
    await guardPath(filePath)
    if (!IMAGE_EXTS.has(path.extname(filePath).toLowerCase())) return reply.code(400).send({ error: 'Only image files can be deleted here' })
    try {
      await fs.unlink(filePath)
    } catch (err) {
      throw HttpError.wrap(err, 'art', { message: 'Image not deleted', path: filePath })
    }
    await refreshFolderCovers(path.dirname(filePath))
    deps.log.info('art', 'Image deleted', { path: filePath })
    reply.code(204).send()
  })
}
