/**
 * Which inbox files a call to /api/inbox/promote moved, and which it didn't.
 * The endpoint lists failures by inbox path in `errors` (with a 500 when
 * nothing moved, and no `promoted` key then); everything else was moved.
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
  return { promoted, failed, message }
}
