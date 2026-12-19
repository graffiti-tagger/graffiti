// Reads a 200 answer from POST /api/library/delete, which can still carry
// per-file errors: { deleted: string[], errors: [{ path, error }] }.
export function deleteOutcome(data, paths) {
  const failed = Array.isArray(data?.errors)
    ? data.errors.map(e => ({ path: e.path, error: e.error }))
    : []
  const deletedCount = Array.isArray(data?.deleted) ? data.deleted.length : paths.length - failed.length
  return {
    allDeleted: failed.length === 0,
    deletedCount,
    failed,
    message: `${deletedCount} deleted, ${failed.length} failed`,
  }
}
