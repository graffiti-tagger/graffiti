/**
 * Which inbox files a call to /api/inbox/promote moved, and which it didn't.
 * The endpoint lists failures by inbox path in `errors` (with a 500 when
 * nothing moved, and no `promoted` key then); everything else was moved.
 * `warnings` lists files that made it into the library but whose original
 * could not be removed from the inbox: a success, with an FYI (`notice`).
 * `folderImages.left` lists album folder images left in the inbox
 * (`imagesNotice`), except while part of the album is still there.
 */
export function promoteOutcome(ok, data, paths) {
  const listed = Array.isArray(data?.errors) ? data.errors : []
  const failed = listed.length
    ? listed.filter(e => paths.includes(e.path)).map(e => ({ path: e.path, error: e.error }))
    : ok ? [] : paths.map(path => ({ path, error: data?.error ?? 'Promote failed' }))
  const failedPaths = new Set(failed.map(f => f.path))
  const promoted = paths.filter(p => !failedPaths.has(p))
  const message = failed.length
    ? `${failed.length} file${failed.length === 1 ? ' was' : 's were'} not moved to the library: ${failed[0].error}` +
      (failed.length > 1 ? ` (and ${failed.length - 1} more)` : '')
    : null
  const leftBehind = (Array.isArray(data?.warnings) ? data.warnings : [])
    .filter(w => paths.includes(w.path) && !failedPaths.has(w.path))
    .map(w => ({ path: w.path, warning: w.warning }))
  const reason = leftBehind[0]?.warning.match(/could not be removed from the inbox: (.*)$/)?.[1] ?? leftBehind[0]?.warning
  const notice = leftBehind.length
    ? `${leftBehind.length} file${leftBehind.length === 1 ? ' is' : 's are'} in the library, but ` +
      `${leftBehind.length === 1 ? 'its original' : 'their originals'} could not be removed from the inbox: ${reason}`
    : null
  const imagesLeft = (Array.isArray(data?.folderImages?.left) ? data.folderImages.left : [])
    .filter(l => !/still in the inbox/.test(l.reason))
  const imagesNotice = imagesLeft.length
    ? `${imagesLeft.length} folder image${imagesLeft.length === 1 ? ' was' : 's were'} left in the inbox: ${imagesLeft[0].reason}` +
      (imagesLeft.length > 1 ? ` (and ${imagesLeft.length - 1} more)` : '')
    : null
  return { promoted, failed, message, leftBehind, notice, imagesNotice }
}
