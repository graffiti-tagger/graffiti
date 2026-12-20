// The tag changes a MusicBrainz release would make, and which of them the user
// has unticked. Shared by every release picker.
//
// files: [{ path, filename, current: { key: value }, proposed: { key: value }, keep?: [key] }]
// `keep` lists tags the user chose to keep last time (saved tag preferences);
// they start unticked.

const NUMBER_KEYS = new Set(['tracknumber', 'discnumber', 'tracktotal', 'disctotal'])

const text = v => String(Array.isArray(v) ? (v[0] ?? '') : (v ?? '')).trim()

/** Whether two values of a tag are the same. "1/17", "01" and "1" are the same track number. */
export function sameTagValue(key, a, b) {
  const x = text(a), y = text(b)
  if (x === y) return true
  if (NUMBER_KEYS.has(key)) {
    const nx = /^(\d+)(?:\s*\/.*)?$/.exec(x), ny = /^(\d+)(?:\s*\/.*)?$/.exec(y)
    return !!nx && !!ny && Number(nx[1]) === Number(ny[1])
  }
  return false
}

function changes(file) {
  return Object.entries(file.proposed ?? {})
    .filter(([key, value]) => text(value) !== '' && !sameTagValue(key, file.current?.[key], value))
    .map(([key, value]) => ({ key, current: text(file.current?.[key]), proposed: text(value) }))
}

/** The files with only these tags proposed (a lookup only to find the release ID). */
export function limitToKeys(files, keys) {
  const wanted = new Set(keys)
  return files.map(f => ({ ...f, proposed: Object.fromEntries(Object.entries(f.proposed ?? {}).filter(([k]) => wanted.has(k))) }))
}

/**
 * Only the tags that change. A change that is the same for every file (same
 * old and new value) is listed once under `album`; the rest per file.
 */
export function buildTagDiff(files) {
  const perFile = files.map(f => ({ path: f.path, filename: f.filename ?? f.path.split('/').pop(), rows: changes(f) }))
  const album = []
  if (files.length > 1) {
    for (const row of perFile[0].rows) {
      const same = perFile.every(f => f.rows.some(r => r.key === row.key && r.current === row.current && r.proposed === row.proposed))
      if (same) album.push({ ...row, paths: perFile.map(f => f.path) })
    }
  }
  const shared = new Set(album.map(r => r.key))
  const tracks = perFile
    .map(f => ({ ...f, rows: f.rows.filter(r => !shared.has(r.key)) }))
    .filter(f => f.rows.length > 0)
  const count = album.reduce((n, r) => n + r.paths.length, 0) + tracks.reduce((n, t) => n + t.rows.length, 0)
  return { album, tracks, count }
}

/** The id of one file's tag in the opt-out set. */
export const rowId = (path, key) => `${path}\n${key}`

/** Every (file, tag) the diff would write, as row ids. */
export function diffRowIds(diff) {
  return [
    ...diff.album.flatMap(r => r.paths.map(p => rowId(p, r.key))),
    ...diff.tracks.flatMap(t => t.rows.map(r => rowId(t.path, r.key))),
  ]
}

/** Tags the user kept last time start unticked. */
export function initialOptOuts(files) {
  return new Set(files.flatMap(f => (f.keep ?? []).map(key => rowId(f.path, key))))
}

/** A new opt-out set with `ids` unticked (optOut true) or ticked. */
export function toggleRows(optOut, ids, unticked) {
  const next = new Set(optOut)
  for (const id of ids) unticked ? next.add(id) : next.delete(id)
  return next
}

function entries(diff) {
  return [
    ...diff.album.flatMap(r => r.paths.map(path => ({ path, key: r.key, proposed: r.proposed }))),
    ...diff.tracks.flatMap(t => t.rows.map(r => ({ path: t.path, key: r.key, proposed: r.proposed }))),
  ]
}

/** The tags to write per file: every change still ticked. Files with nothing to write are left out. */
export function writesFor(diff, optOut) {
  const byPath = new Map()
  for (const e of entries(diff)) {
    if (optOut.has(rowId(e.path, e.key))) continue
    if (!byPath.has(e.path)) byPath.set(e.path, {})
    byPath.get(e.path)[e.key] = e.proposed
  }
  return [...byPath].map(([path, tags]) => ({ path, tags }))
}

/** Saved tag preferences: unticked tags are kept next time; ticked ones are cleared. */
export function prefsFor(diff, optOut) {
  const prefsToSet = [], prefsToClear = []
  for (const e of entries(diff)) {
    ;(optOut.has(rowId(e.path, e.key)) ? prefsToSet : prefsToClear).push({ path: e.path, tagKey: e.key })
  }
  return { prefsToSet, prefsToClear }
}
