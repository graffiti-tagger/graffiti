import fs from 'fs/promises'
import path from 'path'
import type { Config } from './config.js'

export const WATCH_INTERVAL_MS = 15_000

export function intervalMsFor(cfg: Pick<Config, 'watchIntervalSec'>): number {
  const sec = Number(cfg.watchIntervalSec)
  if (!Number.isFinite(sec) || sec <= 0) return WATCH_INTERVAL_MS
  return Math.min(3600, Math.max(5, sec)) * 1000
}
const AUDIO_EXTS = new Set(['.flac', '.mp3', '.ogg', '.m4a', '.aac', '.wav', '.aiff'])

// Folders that can't be read are added to `unreadable` (folder -> error), so
// an unreadable inbox isn't mistaken for an empty one.
async function walkAudio(dir: string, out: Map<string, string>, unreadable: Map<string, string>): Promise<Map<string, string>> {
  let entries: import('fs').Dirent[]
  try { entries = await fs.readdir(dir, { withFileTypes: true }) } catch (e) {
    unreadable.set(dir, (e as Error).message)
    return out
  }
  for (const e of entries) {
    if (e.name.startsWith('.')) continue
    const full = path.join(dir, e.name)
    if (e.isDirectory()) await walkAudio(full, out, unreadable)
    else if (AUDIO_EXTS.has(path.extname(e.name).toLowerCase())) {
      try {
        const st = await fs.stat(full)
        out.set(full, `${st.size}:${st.mtimeMs}`)
      } catch { /* vanished */ }
    }
  }
  return out
}

// Polls the inbox recursively. A file is handed to `process` once while it
// stays in the inbox, after its size/mtime is unchanged between two polls
// (the copy/download finished) and nothing else in its folder is still
// changing, so an album is handed over whole. Later changes to a handled file
// (the app's own tag writes, edits during review) don't hand it over again.
// Polling is used instead of fs.watch so nested folders and Docker/network mounts work.
export function startInboxWatcher(
  getConfig: () => Promise<Config>,
  process: (paths: string[], cfg: Config) => Promise<unknown>,
  warn: (msg: string, err: string, path?: string) => void,
  /** Called with the files about to be handed to `process`. */
  onHandOver: (paths: string[]) => void = () => {},
  /** Called when watching the inbox starts or stops (watchFolders or inboxPath changed, or stop()). */
  onWatching: (watching: boolean, inboxPath: string) => void = () => {},
): () => void {
  const pending = new Map<string, string>() // path -> signature last seen
  const handled = new Set<string>()          // paths already handed over
  const reported = new Set<string>()         // unreadable folders already warned about
  let watchingPath: string | null = null

  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined

  const tick = async () => {
    let delay = WATCH_INTERVAL_MS
    try {
      const cfg = await getConfig()
      delay = intervalMsFor(cfg)
      const active = cfg.watchFolders && cfg.inboxPath ? cfg.inboxPath : null
      if (active !== watchingPath) {
        if (watchingPath) onWatching(false, watchingPath)
        if (active) onWatching(true, active)
        watchingPath = active
      }
      if (!active) { pending.clear(); return }
      const unreadable = new Map<string, string>()
      const current = await walkAudio(active, new Map(), unreadable)
      // Warn once per unreadable folder, again only after it was readable in between
      for (const [dir, error] of unreadable) {
        if (!reported.has(dir)) warn('Inbox folder not readable', error, dir)
      }
      for (const dir of [...reported]) if (!unreadable.has(dir)) reported.delete(dir)
      for (const dir of unreadable.keys()) reported.add(dir)

      for (const p of [...handled]) if (!current.has(p)) handled.delete(p)
      for (const p of [...pending.keys()]) if (!current.has(p)) pending.delete(p)

      const stable: string[] = []
      const changingDirs = new Set<string>()
      for (const [p, sig] of current) {
        if (handled.has(p)) continue
        if (pending.get(p) === sig) stable.push(p)
        else { pending.set(p, sig); changingDirs.add(path.dirname(p)) }
      }
      const ready = stable.filter(p => !changingDirs.has(path.dirname(p)))
      if (ready.length === 0) return
      for (const p of ready) { handled.add(p); pending.delete(p) }
      onHandOver(ready)
      await process(ready, cfg)
    } catch (e) {
      warn('inbox-watch: processing failed', (e as Error).message)
    } finally {
      if (!stopped) {
        timer = setTimeout(tick, delay)
        timer.unref?.()
      }
    }
  }
  timer = setTimeout(tick, 0)
  timer.unref?.()
  return () => {
    stopped = true
    clearTimeout(timer)
    if (watchingPath) onWatching(false, watchingPath)
    watchingPath = null
  }
}
