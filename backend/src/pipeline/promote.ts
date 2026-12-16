import fs from 'fs/promises'
import { constants } from 'fs'
import path from 'path'
import type { Config } from '../config.js'
import { driverFor } from '../drivers/index.js'
import { getDb, moveTrackSideRows, removeTracksByPaths } from '../db.js'
import { rescanFile } from '../scanner.js'
import { fixOwnership } from '../privileges.js'

function applyTemplate(template: string, tags: Record<string, string | string[]>, ext: string, padTrackNumber: boolean): string {
  const get = (k: string) => {
    const v = tags[k]
    const s = Array.isArray(v) ? (v[0] ?? '') : (v ?? '')
    return String(s).trim()
  }
  return template.replace(/%(\w+)%/g, (_, key: string) => {
    if (key === 'extension') return ext
    if (key === 'date') return extractYear(get('date')) || 'Unknown'
    if (key === 'tracknumber') {
      const number = get('tracknumber').split('/')[0].trim()
      return (padTrackNumber && /^\d+$/.test(number) ? number.padStart(2, '0') : number) || 'Unknown'
    }
    return get(key) || 'Unknown'
  })
}

export function extractYear(value: string): string {
  const v = value.trim()
  const m = v.match(/(?<!\d)\d{4}(?!\d)/)
  if (m) return m[0]
  const parsed = new Date(v)
  return v && !Number.isNaN(parsed.getTime()) ? String(parsed.getUTCFullYear()) : ''
}

function sanitizePart(part: string): string {
  return part.replace(/\//g, '+').replace(/[<>:"\\|?*\x00-\x1f]/g, '_').replace(/^\.+|\.+$/g, '').trim() || '_'
}

export function libraryDestination(filePath: string, tags: Record<string, string | string[]>, config: Config): string {
  const ext = path.extname(filePath).slice(1)
  return path.join(config.libraryPath, ...config.pathTemplate.split('/').map(part =>
    sanitizePart(applyTemplate(part, tags, config.lowercaseExtension ? ext.toLowerCase() : ext, config.padTrackNumber)),
  ))
}

const HARD_LINK_UNSUPPORTED = new Set(['EXDEV', 'EPERM', 'EOPNOTSUPP', 'ENOSYS'])

/**
 * Move a file to a destination that must not exist yet. Never replaces an
 * existing file: a hard link (same filesystem) or an exclusive copy (across
 * filesystems, e.g. separate inbox and library mounts) is created first, and
 * the source is removed only once the destination is complete.
 */
export async function moveWithoutOverwrite(source: string, destination: string): Promise<void> {
  const taken = () => new Error(`A file already exists at ${destination}`)
  try {
    await fs.link(source, destination)
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'EEXIST') throw taken()
    if (!code || !HARD_LINK_UNSUPPORTED.has(code)) throw err
    try {
      await fs.copyFile(source, destination, constants.COPYFILE_EXCL)
    } catch (copyErr: unknown) {
      if ((copyErr as NodeJS.ErrnoException).code === 'EEXIST') throw taken()
      // COPYFILE_EXCL means any file at destination is our partial copy.
      await fs.rm(destination, { force: true })
      throw copyErr
    }
  }
  await fs.unlink(source)
}

export async function promoteFiles(
  filePaths: string[],
  config: Config,
): Promise<{ promoted: string[]; errors: Array<{ path: string; error: string }> }> {
  const promoted: string[] = []
  const errors: Array<{ path: string; error: string }> = []

  for (const filePath of filePaths) {
    try {
      const driver = driverFor(filePath)
      const tags = await driver.readTags(filePath)
      const destPath = libraryDestination(filePath, tags, config)
      const createdRoot = await fs.mkdir(path.dirname(destPath), { recursive: true })
      await moveWithoutOverwrite(filePath, destPath)
      fixOwnership(destPath, createdRoot)
      await rescanFile(destPath, driver)
      removeTracksByPaths(getDb(), [filePath])
      moveTrackSideRows(getDb(), filePath, destPath)
      promoted.push(destPath)
    } catch (err: unknown) {
      errors.push({ path: filePath, error: (err as Error).message })
    }
  }

  if (promoted.length > 0 && errors.length > 0) {
    console.warn(`promoteFiles: ${promoted.length} promoted, ${errors.length} failed`)
  }

  // Remove empty inbox subdirectories left behind after promotion
  if (config.inboxPath && promoted.length > 0) {
    const dirsToTry = new Set<string>()
    for (const filePath of filePaths) {
      let dir = path.dirname(filePath)
      while (dir !== config.inboxPath && dir.startsWith(config.inboxPath + path.sep)) {
        dirsToTry.add(dir)
        dir = path.dirname(dir)
      }
    }
    // Deepest first so children are removed before parents
    for (const dir of [...dirsToTry].sort((a, b) => b.length - a.length)) {
      try { await fs.rmdir(dir) } catch { /* non-empty or already gone — skip */ }
    }
  }

  return { promoted, errors }
}
