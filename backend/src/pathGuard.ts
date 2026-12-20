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

/** Folders the API may read, write, move or delete in: the library and the inbox. */
export function configRoots(config: Pick<Config, 'libraryPath' | 'inboxPath'>): string[] {
  return [config.libraryPath, config.inboxPath].filter((r): r is string => typeof r === 'string' && r !== '')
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

/** The refusal for a path that is in a root by name but, through a symlink, really somewhere else. */
export const SYMLINK_OUTSIDE = 'Symlinks that point outside the library and inbox are not supported'

async function withinAny(target: string, roots: string[]): Promise<boolean> {
  for (const root of roots) {
    if (root && isWithin(await realLocation(root), target)) return true
  }
  return false
}

/** Whether `p` sits in `folder` by name, before following symlinks inside it. */
async function namedWithin(p: string, folder: string): Promise<boolean> {
  const lexical = path.resolve(p)
  return isWithin(path.resolve(folder), lexical) || isWithin(await realLocation(folder), lexical)
}

/**
 * True if `p` is in one of `roots` by name but, through a symlink, is really
 * somewhere else. Graffiti refuses such files for every operation.
 */
export async function isSymlinkedOut(p: string, roots: string[]): Promise<boolean> {
  for (const root of roots) {
    if (root && await namedWithin(p, root)) return !(await withinAny(await realLocation(p), roots))
  }
  return false
}

/**
 * Throws PathAccessError unless `p` is an absolute path that resolves (after
 * following symlinks) inside one of `roots`. Returns the resolved path.
 * A path in a root that is (or is under) a symlink pointing outside every
 * root is refused with SYMLINK_OUTSIDE.
 */
export async function assertWithinRoots(p: unknown, roots: string[]): Promise<string> {
  if (typeof p !== 'string' || p === '' || p.includes('\0')) throw new PathAccessError('path must be a non-empty string', 400, p)
  if (!path.isAbsolute(p)) throw new PathAccessError('path must be absolute', 400, p)
  // The OS resolves ".." after following symlinks, path.resolve before: refuse rather than guess
  if (p.split(/[\\/]/).includes('..')) throw new PathAccessError('path must not contain ".."', 400, p)
  const target = await realLocation(p)
  if (await withinAny(target, roots)) return target
  if (await isSymlinkedOut(p, roots)) throw new PathAccessError(SYMLINK_OUTSIDE, 403, p)
  throw new PathAccessError('path is outside the library and inbox folders', 403, p)
}

/** assertWithinRoots for each entry of an array of paths. */
export async function assertAllWithinRoots(paths: unknown, roots: string[]): Promise<void> {
  if (!Array.isArray(paths)) throw new PathAccessError('paths must be an array', 400, null)
  for (const p of paths) await assertWithinRoots(p, roots)
}
