// The split of folders that mix releases into one folder per release: the
// preview from the server, and the split exactly as previewed.

const plural = (n, word) => `${n} ${word}${n !== 1 ? 's' : ''}`

/** Every audio move of the preview. */
export const splitMoves = folders => folders.flatMap(f => f.releases.flatMap(r => r.moves))

export const previewSplit = (sendJSON, paths, folderFiles) =>
  sendJSON('/api/library/split-releases/preview', 'POST', { paths, folderFiles })

/** Runs the split as previewed, with only the other files listed. The server refuses if the folders changed since. */
export const runSplit = (sendJSON, paths, folders, folderFiles) =>
  sendJSON('/api/library/split-releases', 'POST', { paths, moves: splitMoves(folders), folderFiles, folderFileMoves: folders.flatMap(f => f.folderFiles), confirmed: true })

/** A path shown from the folder above the mixed one. */
export function shortPath(p, folder) {
  const base = folder.slice(0, folder.lastIndexOf('/') + 1)
  return base && p.startsWith(base) ? p.slice(base.length) : p
}

export function confirmText(folders) {
  const moves = splitMoves(folders)
  const targets = new Set(folders.flatMap(f => f.releases.filter(r => r.moves.length).map(r => r.folder)))
  const others = folders.reduce((n, f) => n + f.folderFiles.length, 0)
  return `Move ${plural(moves.length, 'audio file')} into ${plural(targets.size, 'folder')}${others ? `, and ${plural(others, 'other file')}` : ''}?`
}

export function splitResultText(r) {
  const parts = [`Moved ${plural(r.moved.length, 'audio file')}${r.folderFiles.done.length ? ` and ${plural(r.folderFiles.done.length, 'other file')}` : ''}`]
  if (r.errors.length) parts.push(`${r.errors.length} not moved: ${r.errors[0].error}`)
  if (r.folderFiles.left.length) parts.push(`${plural(r.folderFiles.left.length, 'other file')} left where it was`)
  return parts.join('; ')
}
