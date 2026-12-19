import { fixOwnership } from './privileges.js'
import fs from 'fs'
import fsp from 'fs/promises'
import path from 'path'
import os from 'os'
import unzipper from 'unzipper'
import { pipeline } from 'stream/promises'
import { Readable, Transform } from 'stream'
import type { ReadableStream as WebReadableStream } from 'stream/web'
import { audioExt, isSupportedAudio, isUnsupportedAudio, SUPPORTED_FORMATS_TEXT, UnsupportedFormatError, unsupportedFormatMessage } from './audioFormats.js'
import { idleTimeout, DOWNLOAD_IDLE_TIMEOUT_MS } from './fetchWithTimeout.js'

const MAX_ZIP_FILES = 500
/** Largest upload, download or zip extraction accepted into the inbox. */
export const MAX_INGEST_BYTES = 2 * 1024 * 1024 * 1024 // 2 GB
const MAX_EXTRACT_BYTES = MAX_INGEST_BYTES

export type IngestEvent =
  | { phase: 'downloading'; downloaded: number; total: number | null }
  | { phase: 'extracting'; file: string; n: number; of: number }
  | { phase: 'done'; files: string[] }
  /** Something was left out, e.g. unsupported files in a zip; the rest went in. */
  | { phase: 'warning'; message: string }
  | { phase: 'error'; message: string }

/** The last component of `name` (either slash), or null if nothing usable is left. */
export function safeFileName(name: string): string | null {
  if (name.includes('\0')) return null
  const base = name.split(/[\\/]/).pop()?.trim() ?? ''
  if (base === '' || base === '.' || base === '..') return null
  return base
}

/** A path for `filename` in `dir` that doesn't exist yet. Throws if it would leave `dir`. */
function uniquePath(dir: string, filename: string): string {
  const name = safeFileName(filename)
  if (!name) throw new Error(`Invalid file name: ${JSON.stringify(filename)}`)
  const ext = path.extname(name)
  const base = path.basename(name, ext)
  let p = path.join(dir, name)
  let i = 0
  while (fs.existsSync(p)) p = path.join(dir, `${base} (${++i})${ext}`)
  const rel = path.relative(dir, p)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`Invalid file name: ${JSON.stringify(filename)}`)
  return p
}

function decode(s: string): string {
  try { return decodeURIComponent(s) } catch { return s }
}

function filenameFromHeaders(url: string, contentDisposition: string | null): string {
  if (contentDisposition) {
    const m = contentDisposition.match(/filename\*?=(?:UTF-8'')?["']?([^"'\r\n;]+)/i)
    const name = m?.[1] ? safeFileName(decode(m[1].trim())) : null
    if (name) return name
  }
  try {
    const name = safeFileName(decode(new URL(url).pathname.split('/').pop() ?? ''))
    if (name) return name
  } catch { /* ignore */ }
  return 'download'
}

export async function downloadUrlToInbox(
  url: string,
  inboxPath: string,
  emit: (e: IngestEvent) => void,
  idleTimeoutMs = DOWNLOAD_IDLE_TIMEOUT_MS,
  opts: { maxBytes?: number } = {},
): Promise<string[]> {
  const maxBytes = opts.maxBytes ?? MAX_INGEST_BYTES
  let parsed: URL
  try { parsed = new URL(url) } catch { throw new Error('Only http and https URLs can be downloaded') }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('Only http and https URLs can be downloaded')

  await fsp.mkdir(inboxPath, { recursive: true })

  // Big files are fine, a stalled connection is not: abort after a quiet spell
  const idle = idleTimeout(idleTimeoutMs, 'Download')
  let res: Response
  try {
    res = await fetch(parsed, { redirect: 'follow', signal: idle.signal })
  } catch (e: unknown) {
    throw new Error(`Connection failed: ${(e as Error).message}`)
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${res.statusText}`)
  if (!res.body) throw new Error('Empty response body')

  const tooLarge = () => new Error(`Download too large (limit ${Math.round(maxBytes / 1024 / 1024)} MB)`)
  const contentType = res.headers.get('content-type') ?? ''
  const total = res.headers.get('content-length') ? parseInt(res.headers.get('content-length')!) : null
  if (total !== null && total > maxBytes) {
    idle.clear()
    await res.body.cancel().catch(() => {})
    throw tooLarge()
  }
  const filename = filenameFromHeaders(url, res.headers.get('content-disposition'))
  const isZip = /\.zip$/i.test(filename) || contentType.includes('zip')
  const suffix = isZip ? '.zip' : (path.extname(filename) || '')
  const tmpFile = path.join(
    os.tmpdir(),
    `gt-inbox-${Date.now()}-${Math.random().toString(36).slice(2)}${suffix}`
  )

  let downloaded = 0
  const counter = new Transform({
    transform(chunk: Buffer, _enc, done) {
      downloaded += chunk.length
      if (downloaded > maxBytes) return done(tooLarge())
      idle.touch()
      emit({ phase: 'downloading', downloaded, total })
      done(null, chunk)
    },
  })

  try {
    await pipeline(Readable.fromWeb(res.body as WebReadableStream<Uint8Array>), counter, fs.createWriteStream(tmpFile))
    idle.clear()

    if (isZip) {
      return await extractZipToInbox(tmpFile, inboxPath, emit)
    } else {
      if (!isSupportedAudio(filename)) throw new UnsupportedFormatError(unsupportedFormatMessage(filename))
      const dest = uniquePath(inboxPath, filename)
      await fsp.rename(tmpFile, dest)
      fixOwnership(dest)
      const files = [dest]
      emit({ phase: 'done', files })
      return files
    }
  } catch (e) {
    idle.clear()
    await fsp.unlink(tmpFile).catch(() => {})
    throw e
  }
}

function folderNameForZip(zipPath: string, audioEntries: unzipper.File[]): string {
  // If every audio entry shares a single top-level directory, use that name —
  // most Bandcamp/scene zips already have Artist - Album (Year)/ at the root.
  const topDirs = new Set(
    audioEntries.map(f => {
      const parts = f.path.replace(/\\/g, '/').split('/')
      return parts.length > 1 ? parts[0] : ''
    })
  )
  if (topDirs.size === 1) {
    const dir = safeFileName([...topDirs][0])
    if (dir) return dir
  }
  // Fall back to the zip filename without extension
  return path.basename(zipPath, '.zip')
}

export async function extractZipToInbox(
  zipPath: string,
  inboxPath: string,
  emit: (e: IngestEvent) => void
): Promise<string[]> {
  await fsp.mkdir(inboxPath, { recursive: true })

  const directory = await unzipper.Open.file(zipPath)
  const files = directory.files.filter(f =>
    f.type === 'File' && !path.basename(f.path).startsWith('._') && !f.path.includes('__MACOSX/'))
  const audioEntries = files.filter(f => isSupportedAudio(f.path))
  const unsupported = files.filter(f => isUnsupportedAudio(f.path))
  const unsupportedText = () => {
    const exts = [...new Set(unsupported.map(f => audioExt(f.path)))].sort().join(', ')
    return `${unsupported.length} file${unsupported.length === 1 ? '' : 's'} in the zip (${exts}) ${unsupported.length === 1 ? 'is' : 'are'} not supported. Graffiti tags ${SUPPORTED_FORMATS_TEXT}`
  }

  if (audioEntries.length === 0) {
    if (unsupported.length) throw new UnsupportedFormatError(unsupportedText())
    throw new Error('No supported audio files found in zip')
  }
  if (unsupported.length) emit({ phase: 'warning', message: `Skipped: ${unsupportedText()}` })
  const toExtract = audioEntries.slice(0, MAX_ZIP_FILES)
  if (audioEntries.length > MAX_ZIP_FILES) {
    emit({ phase: 'warning', message: `The zip has ${audioEntries.length} audio files; only the first ${MAX_ZIP_FILES} were extracted` })
  }

  // Determine destination subfolder and make it unique if it already exists
  const folderName = folderNameForZip(zipPath, audioEntries)
  const destDir = uniquePath(inboxPath, folderName)
  await fsp.mkdir(destDir, { recursive: true })

  const added: string[] = []
  let totalExtracted = 0

  for (let i = 0; i < toExtract.length; i++) {
    const entry = toExtract[i]
    const filename = path.basename(entry.path)
    emit({ phase: 'extracting', file: filename, n: i + 1, of: toExtract.length })
    totalExtracted += entry.uncompressedSize
    if (totalExtracted > MAX_EXTRACT_BYTES) throw new Error('Extraction size limit exceeded (2 GB)')
    const dest = uniquePath(destDir, filename)
    await pipeline(entry.stream(), fs.createWriteStream(dest))
    added.push(dest)
  }

  emit({ phase: 'done', files: added })
  return added
}

export async function saveUploadedFile(
  stream: Readable,
  filename: string,
  inboxPath: string
): Promise<string | null> {
  if (!isSupportedAudio(filename)) return null
  await fsp.mkdir(inboxPath, { recursive: true })
  const dest = uniquePath(inboxPath, filename)
  await pipeline(stream, fs.createWriteStream(dest))
  return dest
}

export async function saveUploadedZip(
  stream: Readable,
  inboxPath: string,
  emit: (e: IngestEvent) => void
): Promise<string[]> {
  const tmpFile = path.join(
    os.tmpdir(),
    `gt-upload-${Date.now()}-${Math.random().toString(36).slice(2)}.zip`
  )
  try {
    await pipeline(stream, fs.createWriteStream(tmpFile))
    return await extractZipToInbox(tmpFile, inboxPath, emit)
  } finally {
    await fsp.unlink(tmpFile).catch(() => {})
  }
}
