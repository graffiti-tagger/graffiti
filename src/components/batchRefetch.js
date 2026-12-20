// Refetch writes MusicBrainz tags over the user's tags, so a new run (manual
// or automatic) starts as a preview. A run resumed from a checkpoint keeps the
// mode the user started it in.
export function initialDryRun(checkpoint) {
  return checkpoint ? Boolean(checkpoint.dryRun) : true
}

// The label for an album row. "preview" only for a dry run that went through:
// an Apply that then failed must show the failure.
export function albumStatusLabel(item) {
  if (item.status === 'done' && item.previewed) return 'preview'
  if (item.status === 'warn') return 'partly written'
  return item.status
}

// Albums a resumed run doesn't need to do again. Partly written and failed
// albums are retried.
export function isResolved(status) {
  return status === 'done' || status === 'skipped'
}
