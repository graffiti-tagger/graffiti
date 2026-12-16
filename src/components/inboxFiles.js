// "/inbox//Album/" → "/inbox/Album": the settings value is used verbatim for the
// dialog's folders, while the inbox tree's paths are normalised by the server
const normalise = p => (p ?? '').replace(/\/{2,}/g, '/').replace(/(.)\/+$/, '$1')

/** Every file in the /api/inbox tree that is inside folderPath. */
export function filesUnder(entries, folderPath, inboxPath) {
  const folder = normalise(folderPath)
  const files = []
  const collect = (nodes, inside) => {
    for (const n of nodes) {
      if (n.type === 'dir') collect(n.children ?? [], inside || normalise(n.path) === folder)
      else if (inside) files.push(n.path)
    }
  }
  collect(entries ?? [], folder === normalise(inboxPath))
  return files
}
