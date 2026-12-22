// The Artwork panel's text: every image an album or track has, from
// POST /api/art/inventory (read only).

import { plural } from './format.js'

/** "Artwork · 2 embedded · 3 folder files" (plain "Artwork" until loaded). */
export function artworkHeading(inventory) {
  if (!inventory) return 'Artwork'
  const embedded = inventory.embedded?.length ?? 0
  const folder = inventory.folder?.length ?? 0
  const unreadable = inventory.unreadable?.length ?? 0
  if (embedded === 0 && folder === 0 && unreadable === 0) return 'Artwork · none'
  return ['Artwork', `${embedded} embedded`, plural(folder, 'folder file'), unreadable ? `${unreadable} unreadable` : null].filter(Boolean).join(' · ')
}

/** The picture's tag key: "Front cover", "Back cover · Inlay". */
export function pictureKey({ pictureTypeLabel, description }) {
  const d = (description ?? '').trim()
  return d ? `${pictureTypeLabel} · ${d}` : pictureTypeLabel
}

/** "3 of 10 tracks"; null for a single track, where there is nothing to count. */
export function trackCountText(count, total) {
  if (total <= 1) return null
  return `${count} of ${plural(total, 'track')}`
}

/** The badge on the folder's cover image; null for the other images. */
export function folderBadge(image, countsAsCover) {
  if (!image.isCover) return null
  return countsAsCover
    ? { text: 'Counts as cover', muted: false, title: 'The folder\'s cover image; it counts as the front cover in health.' }
    : { text: 'Folder cover', muted: true, title: 'The folder\'s cover image. It does not count as the front cover in health: turn on "A folder image counts as front cover" in Settings.' }
}

const baseName = p => p.slice(p.lastIndexOf('/') + 1)

/** The tracks with these paths, by title (the file name when there is none). */
export function carrierNames(paths, tracks) {
  const byPath = new Map((tracks ?? []).map(t => [t.path, t]))
  return paths.map(p => byPath.get(p)?.title || baseName(p))
}

/** What an image is called in the full-size view. */
export const imageAlt = image => image.name ?? pictureKey(image)

const OPEN_KEY = 'gt:artwork:open'

/** Whether the panel was left open this session (sessionStorage); closed by default. */
export function artworkOpen(storage) {
  try { return storage?.getItem(OPEN_KEY) === '1' } catch { return false }
}

export function rememberArtworkOpen(storage, open) {
  try { storage?.setItem(OPEN_KEY, open ? '1' : '0') } catch { /* not remembered */ }
}
