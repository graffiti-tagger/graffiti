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

export const SYMLINK_COPY_ONLY = 'symlinked inbox files can only be imported with Copy'

/** What a request does with a path. Reading includes copying into the library. */
export type PathAccess = 'read' | 'write'

async function withinAny(target: string, roots: string[]): Promise<boolean> {
  for (const root of roots) {
    if (root && isWithin(await realLocation(root), target)) return true
  }
  return false
}

/** Whether `p` sits in `folder` by name, before following symlinks inside it. */
async function namedWithin(p: string, folder: string | undefined): Promise<boolean> {
  if (!folder) return false
  const lexical = path.resolve(p)
  return isWithin(path.resolve(folder), lexical) || isWithin(await realLocation(folder), lexical)
}

/**
 * True if `p` is in one of `roots` by name but, through a symlink, is really
 * somewhere else: a file Graffiti may read or copy but must not change.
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
 *
 * With `access: 'read'` and `inbox`, a path in the inbox that is (or is under)
 * a symlink pointing elsewhere is allowed too: it may be read or copied into
 * the library. Writing, moving or deleting it is refused with SYMLINK_COPY_ONLY.
 */
export async function assertWithinRoots(
  p: unknown,
  roots: string[],
  opts: { access?: PathAccess; inbox?: string } = {},
): Promise<string> {
  if (typeof p !== 'string' || p === '' || p.includes('\0')) throw new PathAccessError('path must be a non-empty string', 400, p)
  if (!path.isAbsolute(p)) throw new PathAccessError('path must be absolute', 400, p)
  // The OS resolves ".." after following symlinks, path.resolve before: refuse rather than guess
  if (p.split(/[\\/]/).includes('..')) throw new PathAccessError('path must not contain ".."', 400, p)
  const target = await realLocation(p)
  if (await withinAny(target, roots)) return target
  if (await namedWithin(p, opts.inbox)) {
    if (opts.access === 'read') return target
    throw new PathAccessError(SYMLINK_COPY_ONLY, 403, p)
  }
  throw new PathAccessError('path is outside the library and inbox folders', 403, p)
}

/** assertWithinRoots for each entry of an array of paths. */
export async function assertAllWithinRoots(
  paths: unknown,
  roots: string[],
  opts: { access?: PathAccess; inbox?: string } = {},
): Promise<void> {
  if (!Array.isArray(paths)) throw new PathAccessError('paths must be an array', 400, null)
  for (const p of paths) await assertWithinRoots(p, roots, opts)
}
