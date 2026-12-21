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

/** A work file's name: `.<name>.gt-work-<uuid>`, or with `.stream` (decodeRepair.ts). */
const WORK_FILE = /^\..+\.gt-work-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(\.stream)?$/

/**
 * Removes work files a crash left behind under root: only names of the
 * work file pattern, only regular files older than maxAgeMs (a write in
 * progress is never that old). Links are not followed. Returns the paths
 * removed.
 */
export async function removeStaleWorkFiles(root: string, maxAgeMs: number): Promise<string[]> {
  const removed: string[] = []
  const before = Date.now() - maxAgeMs
  const walk = async (dir: string): Promise<void> => {
    let entries
    try { entries = await fs.readdir(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      const p = path.join(dir, e.name)
      if (e.isDirectory()) { await walk(p); continue }
      if (!e.isFile() || !WORK_FILE.test(e.name)) continue
      try {
        const st = await fs.lstat(p)
        if (st.isFile() && st.mtimeMs < before) { await fs.rm(p); removed.push(p) }
      } catch { /* gone meanwhile */ }
    }
  }
  await walk(root)
  return removed
}
