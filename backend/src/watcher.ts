import fs from 'fs/promises'
import path from 'path'
import type { Config } from './config.js'
import { isSupportedAudio, isUnsupportedAudio } from './audioFormats.js'
import { configRoots, isSymlinkedOut } from './pathGuard.js'
import { newlySymlinked } from './inboxList.js'

export const WATCH_INTERVAL_MS = 15_000

/** A timer handle: Node's, or a test clock's. */
export interface WatchTimer { unref?(): unknown }

/** How the watcher schedules its polls. Tests pass a fake clock. */
export interface WatchTimers {
  setTimeout(fn: () => Promise<void>, ms: number): WatchTimer
  clearTimeout(timer: WatchTimer | undefined): void
}

const realTimers: WatchTimers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: timer => clearTimeout(timer as ReturnType<typeof setTimeout> | undefined),
}

export function intervalMsFor(cfg: Pick<Config, 'watchIntervalSec'>): number {
  const sec = Number(cfg.watchIntervalSec)
  if (!Number.isFinite(sec) || sec <= 0) return WATCH_INTERVAL_MS
  return Math.min(3600, Math.max(5, sec)) * 1000
}

interface Walk {
  audio: Map<string, string>      // supported audio files, path -> size:mtime
  unsupported: string[]           // audio files Graffiti can't tag
  symlinked: string[]             // supported audio files that are symlinks to outside `roots`
  unreadable: Map<string, string> // folder -> error, so an unreadable inbox isn't mistaken for an empty one
}

// Symlinked folders are not followed (Dirent.isDirectory is false for them)
async function walkAudio(
  dir: string, roots: string[], out: Walk = { audio: new Map(), unsupported: [], symlinked: [], unreadable: new Map() },
): Promise<Walk> {
  let entries: import('fs').Dirent[]
  try { entries = await fs.readdir(dir, { withFileTypes: true }) } catch (e) {
    out.unreadable.set(dir, (e as Error).message)
    return out
  }
  for (const e of entries) {
    if (e.name.startsWith('.')) continue
    const full = path.join(dir, e.name)
    if (e.isDirectory()) await walkAudio(full, roots, out)
    else if (isUnsupportedAudio(e.name)) out.unsupported.push(full)
    else if (isSupportedAudio(e.name)) {
      if (e.isSymbolicLink() && await isSymlinkedOut(full, roots)) { out.symlinked.push(full); continue }
      try {
        const st = await fs.stat(full)
        out.audio.set(full, `${st.size}:${st.mtimeMs}`)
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
  /** Called once with audio files in the inbox that Graffiti can't tag. */
  onUnsupported: (paths: string[]) => void = () => {},
  /** Called when watching the inbox starts or stops (watchFolders or inboxPath changed, or stop()). */
  onWatching: (watching: boolean, inboxPath: string) => void = () => {},
  /** Called once with audio files that are symlinks to outside the library and inbox; they are left alone. */
  onSymlinked: (paths: string[]) => void = () => {},
  timers: WatchTimers = realTimers,
): () => void {
  const pending = new Map<string, string>() // path -> signature last seen
  const handled = new Set<string>()          // paths already handed over
  const reported = new Set<string>()         // unsupported paths already reported
  const reportedUnreadable = new Set<string>() // unreadable folders already warned about
  let watchingPath: string | null = null

  let stopped = false
  let timer: WatchTimer | undefined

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
      const { audio: current, unsupported, symlinked, unreadable } = await walkAudio(active, configRoots(cfg))
      const newlyLinked = newlySymlinked(symlinked)
      if (newlyLinked.length) onSymlinked(newlyLinked)
      // Warn once per unreadable folder, again only after it was readable in between
      for (const [dir, error] of unreadable) {
        if (!reportedUnreadable.has(dir)) warn('Inbox folder not readable', error, dir)
      }
      for (const dir of [...reportedUnreadable]) if (!unreadable.has(dir)) reportedUnreadable.delete(dir)
      for (const dir of unreadable.keys()) reportedUnreadable.add(dir)
      const unsupportedNow = new Set(unsupported)
      for (const p of [...reported]) if (!unsupportedNow.has(p)) reported.delete(p)
      const newlyUnsupported = unsupported.filter(p => !reported.has(p))
      if (newlyUnsupported.length) {
        for (const p of newlyUnsupported) reported.add(p)
        onUnsupported(newlyUnsupported)
      }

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
        timer = timers.setTimeout(tick, delay)
        timer.unref?.()
      }
    }
  }
  timer = timers.setTimeout(tick, 0)
  timer.unref?.()
  return () => {
    stopped = true
    timers.clearTimeout(timer)
    if (watchingPath) onWatching(false, watchingPath)
    watchingPath = null
  }
}
