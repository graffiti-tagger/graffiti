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
//   against the source's size, then put in place under its name. A crash or
//   a failed copy leaves at most a hidden work file, never half a file under
//   the destination's name.
// - The source is removed only once the destination is complete.
// - Runs under the source's path lock, so a tag or art write to the same
//   file waits for the move (and the reverse).

const HARD_LINK_UNSUPPORTED = new Set(['EXDEV', 'EPERM', 'EOPNOTSUPP', 'ENOSYS'])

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
    let copied = true
    if (!opts.copy) {
      // A copy must be a file of its own: a hard link would let tag edits in
      // the library change the original too.
      try {
        await fs.link(source, destination)
        copied = false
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

/** Copies source to a work file beside destination, checks it, then gives it destination's name. */
async function copyInPlace(source: string, destination: string): Promise<void> {
  const work = path.join(path.dirname(destination), `.${path.basename(destination)}.gt-work-${randomUUID()}`)
  try {
    await fs.copyFile(source, work, constants.COPYFILE_EXCL)
    const [want, got] = await Promise.all([fs.stat(source), fs.stat(work)])
    if (got.size !== want.size) throw new Error(`The copy of ${source} is incomplete: ${got.size} of ${want.size} bytes`)
    try {
      // Fails if a file took the name meanwhile: never replaces it
      await fs.link(work, destination)
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'EEXIST') throw destinationTaken(destination)
      if (!code || !HARD_LINK_UNSUPPORTED.has(code)) throw err
      // No hard links on this filesystem: hold the name with an empty file
      // (fails if it is taken), then rename the copy over that file
      try {
        await (await fs.open(destination, 'wx')).close()
      } catch (holdErr: unknown) {
        if ((holdErr as NodeJS.ErrnoException).code === 'EEXIST') throw destinationTaken(destination)
        throw holdErr
      }
      try {
        await fs.rename(work, destination)
      } catch (renameErr: unknown) {
        await fs.rm(destination, { force: true })
        throw renameErr
      }
    }
  } finally {
    await fs.rm(work, { force: true })
  }
}
