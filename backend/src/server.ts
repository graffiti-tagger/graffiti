// Startup: settings, drivers and logging; the API (routes/); the built UI in
// production; the inbox watcher and the AcoustID queue checks.
import fastifyStatic from '@fastify/static'
import path from 'path'
import { fileURLToPath } from 'url'
import { readConfig } from './config.js'
import { getVersion } from './version.js'
import { initDrivers } from './drivers/index.js'
import { setTagFormats } from './tagFormats.js'
import { getDb } from './db.js'
import { applyStoredMappings } from './tagMappings.js'
import { SUPPORTED_FORMATS_TEXT } from './audioFormats.js'
import { startBatchJob, waitForBatchJob } from './batch.js'
import { startInboxWatcher } from './watcher.js'
import { applyPuidPgid } from './privileges.js'
import { log, setLogLevel, getLogLevel } from './eventLog.js'
import { folderProblems } from './folderAccess.js'
import { createApp } from './app.js'
import { appDeps, registerRoutes, reportSymlinked } from './routes/index.js'
import { startAcoustIDQueueChecks } from './acoustidQueue.js'
import { removeStaleWorkFiles } from './workFile.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PORT = Number(process.env.PORT ?? 3001)

async function start() {
  const ownershipProblems = applyPuidPgid()
  const config = await readConfig()
  initDrivers(config.bins)
  setTagFormats(config.tagFormats)
  // The user's per-format tag names (Settings → Tags, "Same tag as…")
  applyStoredMappings(getDb())
  setLogLevel(config.logLevel)
  log.info('system', `Graffiti ${getVersion()} started`, { details: {
    uid: process.getuid?.(), gid: process.getgid?.(), groups: process.getgroups?.(),
    library: config.libraryPath, inbox: config.inboxPath, logLevel: getLogLevel(),
  } })
  for (const p of ownershipProblems) log.warn('system', p.problem, { path: p.path })
  for (const p of await folderProblems(config)) log.error('system', p.problem, { path: p.path })

  const app = await createApp({ logger: true })

  if (process.env.NODE_ENV === 'production') {
    const publicDir = path.join(__dirname, '..', 'public')
    await app.register(fastifyStatic, { root: publicDir, wildcard: false })
    app.setNotFoundHandler(async (req, reply) => {
      if (req.url.startsWith('/api')) { reply.code(404); return { error: 'Not found' } }
      return reply.sendFile('index.html')
    })
  }

  await registerRoutes(app, appDeps())

  startAcoustIDQueueChecks()

  // Work files a crash left behind (tag writes, the tag format fix): an
  // hour old is past any write still running. In the background.
  void removeStaleWorkFiles([config.libraryPath, config.inboxPath].filter((p): p is string => !!p), 3600_000)
    .then(removed => { if (removed.length) log.info('system', `Removed ${removed.length} work file${removed.length === 1 ? '' : 's'} left by an interrupted write`, { details: { files: removed } }) })
    .catch(err => log.warn('system', `Could not look for leftover work files: ${(err as Error).message}`))

  startInboxWatcher(
    readConfig,
    async (paths, cfg) => {
      const job = startBatchJob(paths, cfg, { replaygain: true, promote: !!cfg.libraryPath })
      await waitForBatchJob(job.id)
    },
    (msg, err, p) => log.warn('watcher', `${msg}: ${err}`, { path: p ?? null }),
    paths => log.info('watcher', `${paths.length} new file(s) in the inbox; starting a job`, { path: paths.length ? path.dirname(paths[0]) : null, details: { files: paths } }),
    paths => log.warn('watcher', `${paths.length} file(s) in the inbox can't be tagged and were left alone. Graffiti tags ${SUPPORTED_FORMATS_TEXT}`, { path: path.dirname(paths[0]), details: { files: paths } }),
    (watching, inboxPath) => log.info('watcher', watching ? 'Watching the inbox for new files' : 'Stopped watching the inbox', { path: inboxPath }),
    reportSymlinked,
  )

  await app.listen({ port: PORT, host: '0.0.0.0' })
}

start().catch(err => {
  console.error(err)
  process.exit(1)
})
