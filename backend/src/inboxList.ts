import fs from 'fs/promises'
import path from 'path'
import { isSupportedAudio } from './audioFormats.js'
import { isSymlinkedOut } from './pathGuard.js'

export interface InboxEntry {
  name: string; path: string; type: 'file' | 'dir'; ext?: string; children?: InboxEntry[]
}

/**
 * The supported audio files under `inboxPath`, as a tree, and the audio files
 * left out because they are symlinks pointing outside `roots`. Symlinked
 * folders are not followed. Folders with nothing listed are left out.
 */
export async function listInbox(inboxPath: string, roots: string[]): Promise<{ entries: InboxEntry[]; symlinked: string[] }> {
  const symlinked: string[] = []

  async function walk(dir: string): Promise<InboxEntry[]> {
    let entries: import('fs').Dirent[]
    try { entries = await fs.readdir(dir, { withFileTypes: true }) } catch { return [] }

    const result: InboxEntry[] = []
    for (const e of entries) {
      if (e.name.startsWith('.')) continue
      const fullPath = path.join(dir, e.name)
      if (e.isDirectory()) {
        const children = await walk(fullPath)
        if (children.length) result.push({ name: e.name, path: fullPath, type: 'dir', children })
      } else if (isSupportedAudio(e.name)) {
        if (e.isSymbolicLink() && await isSymlinkedOut(fullPath, roots)) symlinked.push(fullPath)
        else result.push({ name: e.name, path: fullPath, type: 'file', ext: path.extname(e.name).toLowerCase().slice(1) })
      }
    }
    return result.sort((a, b) => {
      if (a.type !== b.type) return a.type === 'dir' ? -1 : 1
      return a.name.localeCompare(b.name)
    })
  }

  return { entries: await walk(inboxPath), symlinked }
}

// Symlinked inbox files already reported to the event log, shared by the
// inbox listing and the folder watcher so each file is reported once
const reported = new Set<string>()

/**
 * Of `found`, every symlinked file a full walk of the inbox saw, those not
 * reported yet. Files no longer there are forgotten, so they are reported
 * again if they come back.
 */
export function newlySymlinked(found: string[]): string[] {
  const now = new Set(found)
  for (const p of [...reported]) if (!now.has(p)) reported.delete(p)
  const fresh = found.filter(p => !reported.has(p))
  for (const p of fresh) reported.add(p)
  return fresh
}
