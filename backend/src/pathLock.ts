import path from 'path'

// Work on one file runs one at a time: a tag write and an art write to the
// same file would otherwise each start from the same original, and the
// rename of the second would drop the first one's change.
const tails = new Map<string, Promise<void>>()

/** Runs fn once earlier work on the same file has finished (failed or not). */
export async function withPathLock<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
  const key = path.resolve(filePath)
  const before = tails.get(key) ?? Promise.resolve()
  const run = before.then(fn)
  const tail = run.then(() => {}, () => {})
  tails.set(key, tail)
  try {
    return await run
  } finally {
    if (tails.get(key) === tail) tails.delete(key)
  }
}
