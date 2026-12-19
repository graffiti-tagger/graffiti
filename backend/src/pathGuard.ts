import fs from 'fs/promises'
import path from 'path'
import type { Config } from './config.js'

/** A client-supplied path that is malformed (400) or outside the allowed folders (403). */
export class PathAccessError extends Error {
  constructor(message: string, readonly statusCode: 400 | 403, readonly path: unknown) {
    super(message)
    this.name = 'PathAccessError'
  }
}

/** Folders the API may read, write, move or delete in. */
export function configRoots(config: Pick<Config, 'libraryPath' | 'inboxPath' | 'backupPath'>): string[] {
  return [config.libraryPath, config.inboxPath, config.backupPath].filter((r): r is string => typeof r === 'string' && r !== '')
}

function isMissing(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException).code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

/**
 * The real location of `p` with symlinks resolved. For a path that does not
 * exist yet, resolves the nearest existing parent and appends the rest.
 */
async function realLocation(p: string): Promise<string> {
  const rest: string[] = []
  let current = path.resolve(p)
  for (;;) {
    try {
      return path.join(await fs.realpath(current), ...rest.reverse())
    } catch (err) {
      if (!isMissing(err)) throw err
      const parent = path.dirname(current)
      if (parent === current) return path.join(current, ...rest.reverse())
      rest.push(path.basename(current))
      current = parent
    }
  }
}

function isWithin(root: string, target: string): boolean {
  const rel = path.relative(root, target)
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel))
}

/**
 * Throws PathAccessError unless `p` is an absolute path that resolves (after
 * following symlinks) inside one of `roots`. Returns the resolved path.
 */
export async function assertWithinRoots(p: unknown, roots: string[]): Promise<string> {
  if (typeof p !== 'string' || p === '' || p.includes('\0')) throw new PathAccessError('path must be a non-empty string', 400, p)
  if (!path.isAbsolute(p)) throw new PathAccessError('path must be absolute', 400, p)
  const target = await realLocation(p)
  for (const root of roots) {
    if (!root) continue
    if (isWithin(await realLocation(root), target)) return target
  }
  throw new PathAccessError('path is outside the library and inbox folders', 403, p)
}

/** assertWithinRoots for each entry of an array of paths. */
export async function assertAllWithinRoots(paths: unknown, roots: string[]): Promise<void> {
  if (!Array.isArray(paths)) throw new PathAccessError('paths must be an array', 400, null)
  for (const p of paths) await assertWithinRoots(p, roots)
}
