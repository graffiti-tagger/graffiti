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
