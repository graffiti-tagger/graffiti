// Helpers for the "Review file paths" dialog: show each proposed move
// relative to the library root, with the part that changes picked out.

/** `file` relative to `root`, or `file` unchanged when it is not inside it. */
export function relativeTo(root, file) {
  if (!root) return file
  const base = root.endsWith('/') ? root : `${root}/`
  return file.startsWith(base) ? file.slice(base.length) : file
}

/**
 * Split two paths into what they share at the start and end, and the part
 * in between that is removed from `from` and added in `to`.
 */
export function pathDiff(from, to) {
  const a = [...from]
  const b = [...to]
  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start++
  let end = 0
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++
  return {
    prefix: a.slice(0, start).join(''),
    removed: a.slice(start, a.length - end).join(''),
    added: b.slice(start, b.length - end).join(''),
    suffix: a.slice(a.length - end).join(''),
  }
}

/**
 * Whether the move visibly changes the path. Paths that differ only in
 * Unicode normalization (é as one character or as e + accent, common for
 * files copied from a Mac) look the same.
 */
export function pathChanges(from, to) {
  return from.normalize('NFC') !== to.normalize('NFC')
}

/** The moves ticked when the dialog opens: those that visibly change the path. */
export function initialSelection(results) {
  return Object.fromEntries(results
    .filter(item => item.destination && pathChanges(item.path, item.destination))
    .map(item => [item.path, true]))
}

/** The library root from the server, or else the deepest folder every path shares. */
export function libraryRootOf(serverRoot, results) {
  if (serverRoot) return serverRoot
  const dirs = results.flatMap(r => [r.path, r.destination].filter(Boolean))
    .map(p => p.split('/').slice(0, -1))
  if (!dirs.length) return null
  let common = dirs[0]
  for (const d of dirs.slice(1)) {
    let i = 0
    while (i < common.length && i < d.length && common[i] === d[i]) i++
    common = common.slice(0, i)
  }
  const root = common.join('/')
  return root || null
}
