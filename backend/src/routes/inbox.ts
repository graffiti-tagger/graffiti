// The inbox: list, download or upload files into it, write tags to a file,
// promote files to the library, and background batch jobs.
import type { FastifyPluginAsync } from 'fastify'
import path from 'path'
import { blockedReadOnlyKeys } from '../db.js'
import { UnsupportedFormatError, unsupportedFormatMessage } from '../audioFormats.js'
import { saveUploadedFile, saveUploadedZip, type downloadUrlToInbox, type IngestEvent } from '../inbox-ingest.js'
import { promoteFiles } from '../pipeline/promote.js'
import { snapshotJob, listBatchJobs, getBatchJob, dismissBatchJob, type startBatchJob } from '../batch.js'
import { configRoots } from '../pathGuard.js'
import { listInbox, newlySymlinked } from '../inboxList.js'
import { HttpError } from '../httpError.js'
import type { CoreDeps, TagIoDeps } from './types.js'
import { SSE_HEADERS } from './sse.js'
import { object, idParams, optionalPathList, pathList, pathString, tagMapWithNulls } from './schemas.js'

export interface InboxRouteDeps extends CoreDeps, Pick<TagIoDeps, 'updateTags'> {
  downloadUrlToInbox: typeof downloadUrlToInbox
  startBatchJob: typeof startBatchJob
  /** Logs inbox files that are symlinks to elsewhere (left out of the list). */
  reportSymlinked: (paths: string[]) => void
}

export const inboxRoutes: FastifyPluginAsync<InboxRouteDeps> = async (app, deps) => {
  app.get('/api/inbox', async (_req, reply) => {
    const config = await deps.config()
    if (!config.inboxPath) return reply.code(400).send({ error: 'inboxPath not configured' })

    // Symlinks to files outside the library and inbox can't be imported, so
    // they are left out of the list and reported once in the event log
    const { entries, symlinked } = await listInbox(config.inboxPath, configRoots(config))
    deps.reportSymlinked(newlySymlinked(symlinked))
    return { inboxPath: config.inboxPath, entries }
  })

  app.post<{ Body: { url: string } }>('/api/inbox/add-url', {
    schema: { body: object({ url: { type: 'string', minLength: 1, maxLength: 8192 } }, ['url']) },
  }, async (req, reply) => {
    const { url } = req.body
    if (!/^https?:\/\//i.test(url)) { reply.code(400); return { error: 'only http and https URLs can be downloaded' } }

    reply.hijack()
    const raw = reply.raw
    raw.writeHead(200, SSE_HEADERS)

    const send = (event: IngestEvent) => {
      if (!raw.writableEnded) raw.write(`data: ${JSON.stringify(event)}\n\n`)
    }

    const sendAndLog = (event: IngestEvent) => {
      if (event.phase === 'done') deps.log.info('ingest', `Downloaded ${event.files.length} file(s) to the inbox`, { details: { url, files: event.files } })
      if (event.phase === 'warning') deps.log.warn('ingest', event.message, { details: { url } })
      if (event.phase === 'error') deps.log.error('ingest', `Download failed: ${event.message}`, { details: { url } })
      send(event)
    }
    try {
      const config = await deps.config()
      deps.log.info('ingest', 'Downloading to the inbox', { details: { url } })
      await deps.downloadUrlToInbox(url, config.inboxPath, sendAndLog)
    } catch (err: unknown) {
      if (err instanceof UnsupportedFormatError) {
        deps.log.warn('ingest', `Download refused: ${err.message}`, { details: { url } })
        send({ phase: 'error', message: err.message })
      } else sendAndLog({ phase: 'error', message: (err as Error).message })
    } finally {
      if (!raw.writableEnded) raw.end()
    }
  })

  // Multipart: audio files and .zip files, saved into the inbox
  app.post('/api/inbox/upload', async req => {
    const config = await deps.config()
    const files: string[] = []
    const errors: string[] = []
    // Files left out on purpose (unsupported formats, zip limits); the rest went in
    const warnings: string[] = []

    for await (const part of req.parts()) {
      if (part.type !== 'file') continue
      const ext = path.extname(part.filename).toLowerCase()
      try {
        if (ext === '.zip') {
          const extracted = await saveUploadedZip(part.file, config.inboxPath, e => {
            if (e.phase === 'warning') warnings.push(`${part.filename}: ${e.message}`)
          })
          files.push(...extracted)
        } else {
          const saved = await saveUploadedFile(part.file, part.filename, config.inboxPath)
          if (saved) files.push(saved)
          else { await part.file.resume(); warnings.push(unsupportedFormatMessage(part.filename)) }
        }
      } catch (e: unknown) {
        if (e instanceof UnsupportedFormatError) warnings.push(`${part.filename}: ${e.message}`)
        else errors.push(`${part.filename}: ${(e as Error).message}`)
      }
    }

    if (files.length) deps.log.info('ingest', `Uploaded ${files.length} file(s) to the inbox`, { details: { files } })
    for (const w of warnings) deps.log.warn('ingest', `Upload: ${w}`)
    for (const e of errors) deps.log.error('ingest', `Upload failed: ${e}`)
    return { files, errors, warnings }
  })

  app.post<{ Body: { path: string; tags: Record<string, string | string[] | null> } }>('/api/inbox/apply-tags', {
    schema: { body: object({ path: pathString, tags: tagMapWithNulls }, ['path', 'tags']) },
  }, async (req, reply) => {
    const { path: filePath, tags } = req.body
    await deps.guardPaths([filePath])
    const blocked = blockedReadOnlyKeys(deps.db(), Object.keys(tags))
    if (blocked.length) { reply.code(400); return { error: 'read-only tag(s) cannot be modified: ' + blocked.join(', ') } }
    try {
      // Only keys with a value are written, so an empty field in the
      // dialog doesn't remove a tag the file has
      const changes = Object.fromEntries(Object.entries(tags).filter((e): e is [string, string | string[]] => e[1] !== '' && e[1] !== null))
      await deps.updateTags(filePath, changes, { source: 'tags', reason: 'Tags written' })
      return { ok: true }
    } catch (err: unknown) {
      throw HttpError.wrap(err, 'tags', { message: 'Tags not written', path: filePath })
    }
  })

  // copy: files to copy into the library, leaving the original in the inbox
  app.post<{ Body: { paths: string[]; copy?: string[] } }>('/api/inbox/promote', {
    schema: { body: object({ paths: pathList, copy: optionalPathList }, ['paths']) },
  }, async (req, reply) => {
    const { paths: filePaths, copy } = req.body
    await deps.guardPaths(filePaths)

    const config = await deps.config()
    if (!config.libraryPath) { reply.code(400); return { error: 'libraryPath not configured' } }

    const { promoted, errors, warnings, folderImages } = await promoteFiles(filePaths, config, { copy })
    if (errors.length > 0 && promoted.length === 0) {
      reply.code(500)
      return { error: errors[0].error, errors, warnings, folderImages }
    }
    return { promoted, errors, warnings, folderImages }
  })

  // --- Background batch jobs (process → ReplayGain → promote) ---

  app.post<{ Body: { paths: string[]; replaygain?: boolean; promote?: boolean; copy?: boolean } }>('/api/inbox/batch', {
    schema: { body: object({ paths: pathList, replaygain: { type: 'boolean' }, promote: { type: 'boolean' }, copy: { type: 'boolean' } }, ['paths']) },
  }, async (req, reply) => {
    const { paths, replaygain = true, promote = true, copy = false } = req.body
    await deps.guardPaths(paths)
    const config = await deps.config()
    if (promote && !config.libraryPath) { reply.code(400); return { error: 'libraryPath not configured' } }
    const job = deps.startBatchJob(paths, config, { replaygain, promote, copy })
    reply.code(202)
    return snapshotJob(job)
  })

  app.get('/api/inbox/batch', async () => listBatchJobs().map(snapshotJob))

  app.get<{ Params: { id: string } }>('/api/inbox/batch/:id', { schema: { params: idParams } }, async (req, reply) => {
    const job = getBatchJob(req.params.id)
    if (!job) { reply.code(404); return { error: 'job not found' } }
    return snapshotJob(job)
  })

  app.delete<{ Params: { id: string } }>('/api/inbox/batch/:id', { schema: { params: idParams } }, async (req, reply) => {
    if (!dismissBatchJob(req.params.id)) { reply.code(409); return { error: 'job not found or still running' } }
    reply.code(204).send()
  })
}
