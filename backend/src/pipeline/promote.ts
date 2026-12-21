import fs from 'fs/promises'
import path from 'path'
import type { Config } from '../config.js'
import { driverFor } from '../drivers/index.js'
import { getDb, moveTrackSideRows, removeTracksByPaths } from '../db.js'
import { rescanFile } from '../scanner.js'
import { fixOwnership } from '../privileges.js'
import { configRoots, isSymlinkedOut, SYMLINK_OUTSIDE } from '../pathGuard.js'
import { errorDetails, log } from '../eventLog.js'
import { currentSignal, uncancellable } from '../cancel.js'
import { moveFile } from '../fileMove.js'
import { isSupportedAudio, isUnsupportedAudio } from '../audioFormats.js'
import { listFolderImages } from '../art.js'
import { refreshFolderCovers } from '../scanner.js'

const tagText = (tags: Record<string, string | string[]>, k: string): string => {
  const v = tags[k]
  const s = Array.isArray(v) ? (v[0] ?? '') : (v ?? '')
  return String(s).trim()
}

/**
 * The disc number, unpadded, for a release with more than one disc; empty for
 * a single-disc album. The total comes from DISCTOTAL or "n/m" in DISCNUMBER
 * (MusicBrainz matches write both). Without a total, disc 2 and later still
 * count as multi-disc, so they can never share a path with disc 1.
 */
function discText(tags: Record<string, string | string[]>): string {
  const [numberPart, totalPart] = tagText(tags, 'discnumber').split('/').map(s => s.trim())
  const disc = Number.parseInt(numberPart ?? '', 10)
  if (!Number.isFinite(disc) || disc < 1) return ''
  const total = Number.parseInt(tagText(tags, 'disctotal') || totalPart || '', 10)
  return (Number.isFinite(total) ? total > 1 : disc > 1) ? String(disc) : ''
}

/** A placeholder's value, or '' when the file has none. */
function placeholderValue(key: string, tags: Record<string, string | string[]>, ext: string, padTrackNumber: boolean): string {
  if (key === 'extension') return ext
  if (key === 'disc') return discText(tags)
  if (key === 'date') return extractYear(tagText(tags, 'date'))
  if (key === 'tracknumber') {
    const number = tagText(tags, 'tracknumber').split('/')[0].trim()
    return padTrackNumber && /^\d+$/.test(number) ? number.padStart(2, '0') : number
  }
  return tagText(tags, key)
}

const ESCAPED_OPEN = '\u0001'
const ESCAPED_CLOSE = '\u0002'

/**
 * Resolves the optional parts of a template: "[...]" is kept (without the
 * brackets) when every placeholder inside it has a value, and dropped
 * otherwise. "\[" and "\]" are literal brackets. Placeholders are left for
 * applyTemplate, so a kept part may contain "/" and add a folder.
 */
function resolveOptionalParts(template: string, tags: Record<string, string | string[]>, ext: string, padTrackNumber: boolean): string {
  return template
    .replace(/\\\[/g, ESCAPED_OPEN).replace(/\\\]/g, ESCAPED_CLOSE)
    .replace(/\[([^[\]]*)\]/g, (_, inner: string) => {
      const keys = [...inner.matchAll(/%(\w+)%/g)].map(m => m[1])
      return keys.every(k => placeholderValue(k, tags, ext, padTrackNumber)) ? inner : ''
    })
}

function applyTemplate(template: string, tags: Record<string, string | string[]>, ext: string, padTrackNumber: boolean): string {
  return template
    .replace(/%(\w+)%/g, (_, key: string) => {
      const value = placeholderValue(key, tags, ext, padTrackNumber)
      // %disc% is meant to be empty on single-disc albums
      return value || (key === 'disc' ? '' : 'Unknown')
    })
    .replaceAll(ESCAPED_OPEN, '[').replaceAll(ESCAPED_CLOSE, ']')
}

export function extractYear(value: string): string {
  const v = value.trim()
  const m = v.match(/(?<!\d)\d{4}(?!\d)/)
  if (m) return m[0]
  const parsed = new Date(v)
  return v && !Number.isNaN(parsed.getTime()) ? String(parsed.getUTCFullYear()) : ''
}

export function sanitizePart(part: string): string {
  return part.replace(/\//g, '+').replace(/[<>:"\\|?*\x00-\x1f]/g, '_').replace(/^\.+|\.+$/g, '').trim() || '_'
}

export function libraryDestination(filePath: string, tags: Record<string, string | string[]>, config: Config): string {
  const rawExt = path.extname(filePath).slice(1)
  const ext = config.lowercaseExtension ? rawExt.toLowerCase() : rawExt
  const template = resolveOptionalParts(config.pathTemplate, tags, ext, config.padTrackNumber)
  return path.join(config.libraryPath, ...template.split('/').filter(Boolean).map(part =>
    sanitizePart(applyTemplate(part, tags, ext, config.padTrackNumber)),
  ))
}

export interface PromoteResult {
  /** Library paths of the files now in the library. */
  promoted: string[]
  /** Files left in the inbox, and why. */
  errors: Array<{ path: string; error: string }>
  /** Files moved into the library whose original could not be removed from the inbox. */
  warnings: Array<{ path: string; warning: string }>
  /** Folder images (see FOLDER_COVER_NAMES) carried into the library, and those left in the inbox with why. */
  folderImages: { moved: string[]; left: Array<{ path: string; reason: string }> }
}

const isAudio = (name: string) => isSupportedAudio(name) || isUnsupportedAudio(name)

/**
 * Carries each album folder's images into the library, by the same rules as
 * organize: only when all the folder's audio went to one library folder, and
 * never over an image already there. Copied albums get copied images.
 */
async function carryFolderImages(
  done: Array<{ from: string; to: string; copied: boolean }>,
  inboxPath: string | undefined,
): Promise<PromoteResult['folderImages']> {
  const result: PromoteResult['folderImages'] = { moved: [], left: [] }
  const byFolder = new Map<string, typeof done>()
  for (const d of done) {
    const folder = path.dirname(d.from)
    // Files at the inbox root aren't one album
    if (inboxPath && path.resolve(folder) === path.resolve(inboxPath)) continue
    byFolder.set(folder, [...(byFolder.get(folder) ?? []), d])
  }
  for (const [folder, files] of byFolder) {
    const images = (await listFolderImages(folder)).filter(i => i.cover)
    if (!images.length) continue
    const leave = (reason: string) => { for (const i of images) result.left.push({ path: i.filePath, reason }) }
    const targets = new Set(files.map(f => path.dirname(f.to)))
    const copied = files.every(f => f.copied)
    let entries: string[] = []
    try { entries = await fs.readdir(folder) } catch { continue }
    if (!copied && entries.some(isAudio)) { leave('Some of the album is still in the inbox'); continue }
    if (targets.size > 1) { leave(`The album went to ${targets.size} library folders: ${[...targets].join(', ')}`); continue }
    const destination = [...targets][0]
    let carried = false
    for (const image of images) {
      const to = path.join(destination, image.name)
      try {
        await uncancellable(async () => {
          const { sourceNotRemoved } = await moveFile(image.filePath, to, { copy: copied })
          fixOwnership(to)
          result.moved.push(to)
          carried = true
          if (sourceNotRemoved) result.left.push({ path: image.filePath, reason: `Copied, but the original could not be removed: ${sourceNotRemoved}` })
        })
      } catch (err: unknown) {
        const reason = /already exists/.test((err as Error).message)
          ? `${image.name} already exists in ${destination}; the inbox copy was left`
          : (err as Error).message
        result.left.push({ path: image.filePath, reason })
        log.warn('promote', `Folder image not moved to the library: ${reason}`, { path: image.filePath })
      }
    }
    if (carried) {
      log.info('promote', 'Moved folder images to the library', { path: destination })
      await refreshFolderCovers(destination).catch(() => {})
    }
  }
  return result
}

export async function promoteFiles(
  filePaths: string[],
  config: Config,
  opts: { copy?: string[] } = {},
): Promise<PromoteResult> {
  const promoted: string[] = []
  const done: Array<{ from: string; to: string; copied: boolean }> = []
  const errors: Array<{ path: string; error: string }> = []
  const warnings: Array<{ path: string; warning: string }> = []
  // Files to copy rather than move: their originals stay where they are
  const copy = new Set(opts.copy ?? [])

  // Work out every destination first: files of one batch that would share a
  // path (two discs' track 1 with the same title, say) are all left in the
  // inbox with the reason, instead of moving whichever comes first.
  const planned: Array<{ filePath: string; driver: ReturnType<typeof driverFor>; destPath: string }> = []
  const roots = configRoots(config)
  // A job cancel (see jobs.ts) stops between files; a file being moved finishes
  const signal = currentSignal()
  for (const filePath of filePaths) {
    if (signal?.aborted) break
    // Moving a symlink would put a link to somewhere else into the library;
    // copying would read and tag a file Graffiti does not manage
    if (await isSymlinkedOut(filePath, roots)) {
      errors.push({ path: filePath, error: SYMLINK_OUTSIDE })
      log.warn('security', `Not moved to the library: ${SYMLINK_OUTSIDE}`, { path: filePath })
      continue
    }
    try {
      const driver = driverFor(filePath)
      const tags = await driver.readTags(filePath)
      planned.push({ filePath, driver, destPath: libraryDestination(filePath, tags, config) })
    } catch (err: unknown) {
      errors.push({ path: filePath, error: (err as Error).message })
      log.error('promote', `Not moved to the library: could not read its tags: ${(err as Error).message}`, { path: filePath, details: errorDetails(err) })
    }
  }
  const sharing = new Map<string, number>()
  for (const { destPath } of planned) sharing.set(path.resolve(destPath), (sharing.get(path.resolve(destPath)) ?? 0) + 1)

  for (const { filePath, driver, destPath } of planned) {
    if (signal?.aborted) break
    const count = sharing.get(path.resolve(destPath)) ?? 0
    if (count > 1) {
      const error = `${count} files in this batch would be saved as ${destPath}. ` +
        'Add %disc% (or another tag that tells them apart) to the path template, or correct their tags.'
      errors.push({ path: filePath, error })
      log.error('promote', 'Not moved to the library: another file in this batch has the same library path', { path: filePath, details: { error, destination: destPath } })
      continue
    }
    try {
      await uncancellable(async () => {
        const createdRoot = await fs.mkdir(path.dirname(destPath), { recursive: true })
        const { sourceNotRemoved } = await moveFile(filePath, destPath, { copy: copy.has(filePath) })
        if (sourceNotRemoved) {
          const warning = `Moved to ${destPath}, but the original could not be removed from the inbox: ${sourceNotRemoved}`
          warnings.push({ path: filePath, warning })
          log.warn('promote', warning, { path: filePath, details: { destination: destPath, error: sourceNotRemoved } })
        }
        fixOwnership(destPath, createdRoot)
        await rescanFile(destPath, driver)
        removeTracksByPaths(getDb(), [filePath])
        moveTrackSideRows(getDb(), filePath, destPath)
        promoted.push(destPath)
        done.push({ from: filePath, to: destPath, copied: copy.has(filePath) })
        log.info('promote', 'Moved to the library', { path: destPath, details: { from: filePath } })
      })
    } catch (err: unknown) {
      errors.push({ path: filePath, error: (err as Error).message })
      log.error('promote', `Not moved to the library: ${(err as Error).message}`, { path: filePath, details: { ...errorDetails(err), destination: destPath } })
    }
  }

  if (filePaths.length > 1 || errors.length) {
    const summary = `${promoted.length} of ${filePaths.length} files promoted${signal?.aborted ? ' (cancelled)' : ''}`
    if (errors.length) log.warn('promote', `${summary}; ${errors.length} left in the inbox`, { details: { failed: errors.map(e => e.path) } })
    else log.info('promote', summary)
  }

  const folderImages = await carryFolderImages(done, config.inboxPath)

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

  return { promoted, errors, warnings, folderImages }
}
