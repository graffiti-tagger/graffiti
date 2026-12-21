// Settings, the app version and the external tools' status.
import { setTagFormats } from '../tagFormats.js'
import type { FastifyPluginAsync } from 'fastify'
import type { Config } from '../config.js'
import { getVersion } from '../version.js'
import { runTool, ToolTimeoutError, VERSION_TIMEOUT_MS } from '../runTool.js'
import { LOG_LEVELS, setLogLevel, getLogLevel, isLogLevel } from '../eventLog.js'
import { folderProblems } from '../folderAccess.js'
import { redactSettings, settingsFromUpdate, SettingsError } from '../settingsApi.js'
import { settingsChanges } from '../settingsChanges.js'
import type { CoreDeps } from './types.js'

export interface SettingsRouteDeps extends CoreDeps {
  saveConfig: (config: Config) => Promise<void>
  /** Points the tag drivers at the configured tool paths. */
  applyBins: (bins: Config['bins']) => void
}

const VERSION_FLAGS: Record<string, string[]> = {
  metaflac:      ['--version'],
  vorbiscomment: ['--version'],
  AtomicParsley: ['--version'],
  fpcalc:        ['-version'],
  rsgain:        ['--version'],
  ffprobe:       ['-version'],
  ffmpeg:        ['-version'],
  flac:          ['--version'],
}

export const settingsRoutes: FastifyPluginAsync<SettingsRouteDeps> = async (app, deps) => {
  app.get('/api/tools/status', async () => {
    const config = await deps.config()
    const bins = config.bins as Record<string, string>
    const results: Record<string, { ok: boolean; version: string | null }> = {}
    await Promise.all(
      Object.entries(VERSION_FLAGS).map(async ([key, flags]) => {
        try {
          const { stdout, stderr } = await runTool(bins[key], flags, { timeoutMs: VERSION_TIMEOUT_MS }).catch((err: Error & { stdout?: string; stderr?: string }) => {
            // Some tools exit non-zero for --version; treat any output as success
            if (err instanceof ToolTimeoutError || (!err.stdout && !err.stderr)) throw err
            return { stdout: err.stdout ?? '', stderr: err.stderr ?? '' }
          })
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

  app.get('/api/version', async () => ({ version: getVersion() }))

  // Secrets come back as "" plus a `<key>Set` flag (see settingsApi.ts)
  app.get('/api/settings', async () => redactSettings(await deps.config()))

  // The fields themselves are checked by settingsFromUpdate
  app.put<{ Body: Record<string, unknown> }>('/api/settings', { schema: { body: { type: 'object' } } }, async (req, reply) => {
    const before = await deps.config()
    let next: Config
    try {
      next = settingsFromUpdate(req.body, before)
    } catch (e) {
      if (!(e instanceof SettingsError)) throw e
      deps.log.warn('security', `Settings not saved: ${e.message}`)
      return reply.code(400).send({ error: e.message })
    }
    await deps.saveConfig(next)
    deps.applyBins(next.bins)
    setTagFormats(next.tagFormats)
    // What was saved, compared with what was there (secrets show as "changed" only)
    const changes = settingsChanges(before, await deps.config())
    const logChanges = () => {
      const keys = Object.keys(changes)
      if (keys.length) deps.log.info('settings', `Settings changed: ${keys.join(', ')}`, { details: { changes } })
    }
    // Log at whichever of the old and new log levels is more verbose
    const lowering = isLogLevel(next.logLevel) && LOG_LEVELS.indexOf(next.logLevel) < LOG_LEVELS.indexOf(getLogLevel())
    if (!lowering) logChanges()
    setLogLevel(next.logLevel)
    if (lowering) logChanges()
    if (['libraryPath', 'inboxPath'].some(k => before[k as keyof Config] !== next[k as keyof Config])) {
      for (const p of await folderProblems(next)) deps.log.error('settings', p.problem, { path: p.path })
    }
    reply.code(204).send()
  })
}
