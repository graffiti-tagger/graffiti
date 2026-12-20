// What the command-line drivers share: the tools' paths, buffer and
// timeout settings, and small helpers.
import path from 'path'
import { TAG_TOOL_TIMEOUT_MS, TAG_TOOL_PER_FILE_MS } from '../runTool.js'

export interface CliBinaries {
  metaflac?: string
  vorbiscomment?: string
  AtomicParsley?: string
}

export const DEFAULT_BINS: Required<CliBinaries> = {
  metaflac: 'metaflac',
  vorbiscomment: 'vorbiscomment',
  AtomicParsley: 'AtomicParsley',
}

export const MAX_BUFFER = 50 * 1024 * 1024 // 50 MB — handles large tag batches

// One metaflac call over a whole folder gets more time per file
export const batchTimeout = (files: string[]) => TAG_TOOL_TIMEOUT_MS + files.length * TAG_TOOL_PER_FILE_MS

export const extOf = (filePath: string): string => path.extname(filePath).toLowerCase()

export function formatDuration(secs: number): string {
  const m = Math.floor(secs / 60)
  const s = secs % 60
  return `${m}:${String(s).padStart(2, '0')}`
}

/** Files grouped by folder, in the order first seen. */
export function byFolder(files: string[]): string[][] {
  const groups = new Map<string, string[]>()
  for (const f of files) {
    const dir = path.dirname(f)
    if (!groups.has(dir)) groups.set(dir, [])
    groups.get(dir)!.push(f)
  }
  return [...groups.values()]
}
