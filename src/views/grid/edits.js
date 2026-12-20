// Grid edits. A change is { id, key, value }. Filling an empty tag is
// written straight away; a change that replaces a value already in the file
// waits in a list until the user reviews it, file by file.

/** A track's value as the grid shows and edits it. */
export function cellText(track, key) {
  const v = track?.[key]
  if (v === null || v === undefined) return ''
  if (Array.isArray(v)) return v.join(', ')
  return String(v)
}

const isBlank = text => text.trim() === ''

/** Drops changes that change nothing, and splits the rest into written now and reviewed first. */
export function splitChanges(changes, byId) {
  const direct = []
  const review = []
  for (const c of changes) {
    const track = byId.get(c.id)
    if (!track) continue
    const now = cellText(track, c.key)
    if (c.value === now) continue
    ;(isBlank(now) ? direct : review).push(c)
  }
  return { direct, review }
}

export function bulkChanges(ids, key, value, byId) {
  return ids.filter(id => byId.has(id)).map(id => ({ id, key, value }))
}

const sameCell = (a, b) => a.id === b.id && a.key === b.key

/** Pending changes with new ones added: the newest edit of a cell wins, an edit back to the file's value removes it. */
export function mergePending(pending, changes, byId) {
  let out = pending
  for (const c of changes) {
    out = out.filter(p => !sameCell(p, c))
    const track = byId.get(c.id)
    if (track && cellText(track, c.key) !== c.value) out = [...out, c]
  }
  return out
}

/** The pending value of a cell, or undefined when it has none. */
export const pendingValue = (pending, id, key) => pending.find(p => p.id === id && p.key === key)?.value

/** One PUT /api/tags per file: { id, path, tags }. */
export function writesByTrack(changes, byId) {
  const out = new Map()
  for (const c of changes) {
    const track = byId.get(c.id)
    if (!track?.path) continue
    if (!out.has(c.id)) out.set(c.id, { id: c.id, path: track.path, tags: {} })
    out.get(c.id).tags[c.key] = c.value
  }
  return [...out.values()]
}

const fileName = path => String(path ?? '').split(/[\\/]/).pop()

/** The review list: one row per file and tag. */
export function reviewRows(changes, byId, labelOf) {
  return changes.filter(c => byId.has(c.id)).map(c => {
    const t = byId.get(c.id)
    return { id: c.id, key: c.key, track: t.title || fileName(t.path), path: t.path, tag: labelOf(c.key), from: cellText(t, c.key), to: c.value }
  })
}
