import fs from 'fs/promises'
import path from 'path'
import { randomUUID } from 'crypto'

/**
 * Lets `build` write the new version of `filePath` to a work file beside it,
 * then renames that over the original, so a crash or a failed write can't
 * leave half a file. The new file keeps the original's permissions. Each
 * call gets its own work file name, so concurrent writes don't collide.
 */
export async function replaceViaWorkFile(filePath: string, build: (work: string) => Promise<void>): Promise<void> {
  const work = path.join(path.dirname(filePath), `.${path.basename(filePath)}.gt-work-${randomUUID()}`)
  try {
    const { mode } = await fs.stat(filePath)
    await build(work)
    await fs.chmod(work, mode)
    await fs.rename(work, filePath)
  } catch (err) {
    await fs.rm(work, { force: true })
    throw err
  }
}

/** The name of a work file: `.<name>.gt-work-<uuid>`, with the file's extension or none. */
export const WORK_FILE_NAME = /^\..+\.gt-work-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(\.[A-Za-z0-9]+)?$/

/**
 * Removes the work files a crash left under these folders: regular files
 * named exactly as work files are, untouched for longer than maxAgeMs (no
 * write still running makes one). Symlinks are not followed. Returns the
 * paths removed; folders that can't be read are passed over.
 */
export async function removeStaleWorkFiles(roots: string[], maxAgeMs: number, now = Date.now()): Promise<string[]> {
  const removed: string[] = []
  const walk = async (dir: string): Promise<void> => {
    let entries: import('fs').Dirent[]
    try { entries = await fs.readdir(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      const p = path.join(dir, e.name)
      if (e.isDirectory()) await walk(p)
      else if (e.isFile() && WORK_FILE_NAME.test(e.name)) {
        try {
          const st = await fs.lstat(p)
          if (st.isFile() && now - st.mtimeMs > maxAgeMs) { await fs.rm(p); removed.push(p) }
        } catch { /* gone already, or not ours to remove */ }
      }
    }
  }
  for (const root of new Set(roots.filter(Boolean))) await walk(root)
  return removed
}
