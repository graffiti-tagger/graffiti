// Cover art: embedded and folder images, the Cover Art Archive download,
// embedding and removing art, and saving or deleting folder images.
import type { FastifyPluginAsync } from 'fastify'
import fs from 'fs/promises'
import path from 'path'
import {
  extractAllFlacArt, extractAllMp3Art,
  listFolderImages, findFolderCover, removeEmbeddedArt, addEmbeddedArt,
  pictureTypeLabel, type ArtImage,
} from '../art.js'
import type { fetchCoverArt } from '../pipeline/coverart.js'
import { HttpError } from '../httpError.js'
import type { CoreDeps } from './types.js'
import { object, digits, pathList, pathString, requiredString, shortString } from './schemas.js'

export interface ArtRouteDeps extends CoreDeps {
  /** Downloads a front cover from the Cover Art Archive. */
  fetchCoverArt: typeof fetchCoverArt
}

const ART_BODY_LIMIT = 20 * 1024 * 1024 // 20 MB for base64-encoded image uploads
/** Base64 image data, with or without a data: URL prefix. */
const imageData = { type: 'string', maxLength: ART_BODY_LIMIT } as const
/** ID3 / FLAC picture types are 0 to 20; 3 is the front cover. */
const pictureType = { type: 'integer', minimum: 0, maximum: 20 } as const
const mbid = { type: 'string', minLength: 1, maxLength: 100 } as const

/** Logs a cover art change made to several files, and fails the request if any file failed. */
function artOutcome(deps: CoreDeps, action: string, paths: string[], results: PromiseSettledResult<unknown>[]): void {
  const done = paths.filter((_, i) => results[i].status === 'fulfilled')
  const failed = paths.flatMap((p, i) => {
    const r = results[i]
    return r.status === 'rejected' ? [{ path: p, error: (r.reason as Error)?.message ?? String(r.reason) }] : []
  })
  if (done.length) deps.log.info('art', `${action}: ${done.length} file(s)`, { path: done.length === 1 ? done[0] : path.dirname(done[0]), details: { files: done } })
  if (failed.length) {
    throw new HttpError(500, `Failed for ${failed.length} track(s): ${failed[0].error}`, { source: 'art', path: failed[0].path, details: { failed } })
  }
}

export const artRoutes: FastifyPluginAsync<ArtRouteDeps> = async (app, deps) => {
  const guardPath = (...paths: unknown[]) => deps.guardPaths(paths)

  app.get<{ Querystring: { path: string; index?: string } }>('/api/art', {
    schema: { querystring: object({ path: pathString, index: digits }, ['path']) },
  }, async (req, reply) => {
    const { path: filePath, index: indexStr } = req.query
    await guardPath(filePath)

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
  }>('/api/art/embed', {
    bodyLimit: ART_BODY_LIMIT,
    schema: {
      body: object({ trackPaths: pathList, data: imageData, fromFilePath: pathString, mimeType: requiredString, pictureType }, ['trackPaths', 'mimeType']),
    },
  }, async (req, reply) => {
    const { trackPaths, data, fromFilePath, mimeType, pictureType = 3 } = req.body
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
      trackPaths.map(p => addEmbeddedArt(p, image, mimeType, pictureType, config.bins))
    )
    artOutcome(deps, 'Cover art embedded', trackPaths, results)
    reply.code(204).send()
  })

  app.get<{ Querystring: { releaseId?: string; releaseGroupId?: string; size?: string } }>('/api/art/fetch', {
    schema: { querystring: object({ releaseId: mbid, releaseGroupId: mbid, size: { type: 'string', enum: ['original', '1200', '500', '250'] } }) },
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

  app.post<{
    Body: { folder: string; filename: string; data: string; mimeType?: string }
  }>('/api/art/file', {
    bodyLimit: ART_BODY_LIMIT,
    schema: {
      body: object({ folder: pathString, filename: { type: 'string', minLength: 1, maxLength: 255 }, data: { ...imageData, minLength: 1 }, mimeType: shortString }, ['folder', 'filename', 'data']),
    },
  }, async (req, reply) => {
    const { folder, filename, data } = req.body
    const safeName = path.basename(filename)
    if (!safeName) return reply.code(400).send({ error: 'invalid filename' })
    const base64 = data.replace(/^data:[^;]+;base64,/, '')
    const filePath = path.join(folder, safeName)
    await guardPath(filePath)
    try {
      await fs.writeFile(filePath, Buffer.from(base64, 'base64'))
    } catch (err) {
      throw HttpError.wrap(err, 'art', { message: 'Image not saved', path: filePath })
    }
    deps.log.info('art', 'Image saved', { path: filePath })
    reply.code(201).send({ filePath, name: safeName })
  })

  app.delete<{ Body: { filePath: string } }>('/api/art/file', {
    schema: { body: object({ filePath: pathString }, ['filePath']) },
  }, async (req, reply) => {
    const { filePath } = req.body
    await guardPath(filePath)
    try {
      await fs.unlink(filePath)
    } catch (err) {
      throw HttpError.wrap(err, 'art', { message: 'Image not deleted', path: filePath })
    }
    deps.log.info('art', 'Image deleted', { path: filePath })
    reply.code(204).send()
  })
}
