// Refetch writes MusicBrainz tags over the user's tags, so a new run (manual
// or automatic) starts as a preview. A run resumed from a checkpoint keeps the
// mode the user started it in.
export function initialDryRun(checkpoint) {
  return checkpoint ? Boolean(checkpoint.dryRun) : true
}
