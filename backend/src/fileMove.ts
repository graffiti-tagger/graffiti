import fs from 'fs/promises'
import { constants } from 'fs'
import path from 'path'
import { randomUUID } from 'crypto'
import { withPathLock } from './pathLock.js'
import { log } from './eventLog.js'

// Every file move: promote (inbox to library), organize and path review
// (library to library, with the CLI), and the sidecar files that follow an
// album. The rules:
// - Never replace a file: the destination must not exist.
// - Same filesystem: a hard link, then the source is removed.
// - Across filesystems: a copy to a work file beside the destination, checked
//   against the source's size and flushed to disk, then linked into place.
//   Where the filesystem has no hard links, the work file is copied to the
//   destination with an exclusive create instead.
// - The source is removed only once the destination is complete and on disk.
// - A crash can leave a work file, and (no hard links) part of a copy under
//   the destination's name. The next move to that name finds its own work
//   file, recognises the partial copy as a piece of it, and replaces it. A
//   file at the destination that isn't such a piece is never touched.
// - Work files over an hour old in the destination folder are removed by the
//   next move into it.
// - Runs under the source's path lock, so a tag or art write to the same
//   file waits for the move (and the reverse).

// EOPNOTSUPP (errno 95) arrives from Node as ENOTSUP
const HARD_LINK_UNSUPPORTED = new Set(['EXDEV', 'EPERM', 'EOPNOTSUPP', 'ENOTSUP', 'ENOSYS'])

/** Work files of moves carry this in their name (tag writes use .gt-work-, see workFile.ts). */
export const MOVE_WORK_MARK = '.gt-move-'
const STALE_WORK_MS = 60 * 60 * 1000
/** This process's work files in use, which leftover cleanup must not remove. */
const activeWork = new Set<string>()

export interface MoveOptions {
  /** Leave the source in place; the destination is a file of its own, never a hard link. */
  copy?: boolean
  /**
   * Runs once the destination is complete, before the source is removed
   * (to update the database, say). If it throws, the destination is removed
   * and the source kept.
   */
  beforeRemovingSource?: () => void | Promise<void>
}

export interface MoveResult {
  /** Why the source could not be removed. The destination is in place regardless. */
  sourceNotRemoved?: string
}

/** beforeRemovingSource failed, and the destination could not be removed either. */
export class MoveRollbackError extends Error {
  constructor(readonly error: Error, readonly cleanupError: Error) {
    super(`${error.message}; could not remove destination: ${cleanupError.message}`)
  }
}

const destinationTaken = (destination: string) => new Error(`A file already exists at ${destination}`)

/** Moves (or copies) a file to a destination that must not exist yet. */
export async function moveFile(source: string, destination: string, opts: MoveOptions = {}): Promise<MoveResult> {
  return withPathLock(source, async () => {
    await clearLeftovers(destination)
    let copied = true
    if (!opts.copy) {
      // A copy must be a file of its own: a hard link would let tag edits in
      // the library change the original too.
      try {
        await fs.link(source, destination)
        copied = false
        await flush(path.dirname(destination), true)
      } catch (err: unknown) {
        const code = (err as NodeJS.ErrnoException).code
        if (code === 'EEXIST') throw destinationTaken(destination)
        if (!code || !HARD_LINK_UNSUPPORTED.has(code)) throw err
      }
    }
    if (copied) await copyInPlace(source, destination)

    if (opts.beforeRemovingSource) {
      try {
        await opts.beforeRemovingSource()
      } catch (err: unknown) {
        try { await fs.unlink(destination) } catch (cleanup: unknown) {
          throw new MoveRollbackError(err as Error, cleanup as Error)
        }
        throw err
      }
    }
    log.debug('files', copied ? (opts.copy ? 'Copied' : 'Moved (copied across filesystems)') : 'Moved', { path: destination, details: { from: source } })
    if (opts.copy) return {}

    // The destination is complete. Not being able to remove the original (a
    // folder the app can't write to, a read-only mount) doesn't undo that.
    try {
      await fs.unlink(source)
    } catch (err: unknown) {
      return { sourceNotRemoved: (err as Error).message }
    }
    return {}
  })
}

const isGone = (err: unknown) => (err as NodeJS.ErrnoException).code === 'ENOENT'

/** Flushes a file, or a folder's entries, to disk. Folders that can't be opened for this are skipped. */
async function flush(p: string, folder = false): Promise<void> {
  let fh: fs.FileHandle
  try { fh = await fs.open(p, 'r') } catch (err) { if (folder) return; throw err }
  try {
    await fh.sync()
  } catch (err) {
    // Some filesystems refuse fsync on a folder
    if (!folder) throw err
  } finally {
    await fh.close()
  }
}

/** Whether file a's bytes are the start of file b's (a partial copy of b). */
async function isPieceOf(a: string, b: string): Promise<boolean> {
  const [sa, sb] = await Promise.all([fs.stat(a), fs.stat(b)])
  if (!sa.isFile() || sa.size > sb.size) return false
  const [ha, hb] = await Promise.all([fs.open(a, 'r'), fs.open(b, 'r')])
  try {
    const size = 1 << 20
    const ba = Buffer.alloc(size), bb = Buffer.alloc(size)
    for (let at = 0; at < sa.size; at += size) {
      const n = Math.min(size, sa.size - at)
      await Promise.all([ha.read(ba, 0, n, at), hb.read(bb, 0, n, at)])
      if (!ba.subarray(0, n).equals(bb.subarray(0, n))) return false
    }
    return true
  } finally {
    await Promise.all([ha.close(), hb.close()])
  }
}

/**
 * Removes what crashed moves left in destination's folder: work files over
 * an hour old, and every work file for destination's own name, together with
 * a partial copy under that name when it is a piece of one of them.
 */
async function clearLeftovers(destination: string): Promise<void> {
  const folder = path.dirname(destination)
  const own = `.${path.basename(destination)}${MOVE_WORK_MARK}`
  let names: string[]
  try { names = await fs.readdir(folder) } catch { return }
  const mine: string[] = []
  for (const name of names) {
    if (!name.startsWith('.') || !name.includes(MOVE_WORK_MARK)) continue
    const p = path.join(folder, name)
    if (activeWork.has(p)) continue
    if (name.startsWith(own)) { mine.push(p); continue }
    try {
      if (Date.now() - (await fs.lstat(p)).mtimeMs > STALE_WORK_MS) await fs.rm(p, { force: true })
    } catch { /* gone meanwhile */ }
  }
  if (!mine.length) return
  try {
    const st = await fs.lstat(destination)
    if (st.isFile()) {
      for (const work of mine) {
        if (await isPieceOf(destination, work).catch(() => false)) {
          await fs.unlink(destination)
          log.warn('files', 'Removed a partial copy left by an interrupted move', { path: destination })
          break
        }
      }
    }
  } catch (err) {
    if (!isGone(err)) throw err
  }
  for (const work of mine) await fs.rm(work, { force: true })
}

/** Copies source to a work file beside destination, checks and flushes it, then gives it destination's name. */
async function copyInPlace(source: string, destination: string): Promise<void> {
  const work = path.join(path.dirname(destination), `.${path.basename(destination)}${MOVE_WORK_MARK}${randomUUID()}`)
  activeWork.add(work)
  try {
    await fs.copyFile(source, work, constants.COPYFILE_EXCL)
    const want = (await fs.stat(source)).size
    const checked = async (p: string) => {
      const got = (await fs.stat(p)).size
      if (got !== want) throw new Error(`The copy of ${source} is incomplete: ${got} of ${want} bytes`)
      await flush(p)
    }
    await checked(work)
    try {
      // Fails if a file took the name meanwhile: never replaces it
      await fs.link(work, destination)
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'EEXIST') throw destinationTaken(destination)
      if (!code || !HARD_LINK_UNSUPPORTED.has(code)) throw err
      // No hard links on this filesystem: an exclusive copy of the checked
      // work file. The work file stays until this is done, so a crash here
      // is recognised by the next move.
      try {
        await fs.copyFile(work, destination, constants.COPYFILE_EXCL)
      } catch (copyErr: unknown) {
        if ((copyErr as NodeJS.ErrnoException).code === 'EEXIST') throw destinationTaken(destination)
        // COPYFILE_EXCL: anything at destination now is our partial copy
        await fs.rm(destination, { force: true })
        throw copyErr
      }
      try {
        await checked(destination)
      } catch (checkErr) {
        await fs.rm(destination, { force: true })
        throw checkErr
      }
    }
    await flush(path.dirname(destination), true)
  } finally {
    await fs.rm(work, { force: true })
    activeWork.delete(work)
  }
}
