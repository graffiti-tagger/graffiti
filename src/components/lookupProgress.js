// The release picker's MusicBrainz lookup runs as a job (POST
// /api/library/musicbrainz/lookup). Its events say which step it is on; this
// is the line shown for the latest one.

const STEPS = {
  fingerprint: (n, total) => `Fingerprinting ${n} of ${total}`,
  acoustid: (n, total) => `Looking up ${n} of ${total} on AcoustID`,
  musicbrainz: (n, total) => `Fetching ${n} of ${total} from MusicBrainz`,
}

/** The latest event's line, or what will be looked up before the first one. */
export function lookupStageText(event, trackCount) {
  if (event?.stage === 'track' && STEPS[event.step]) {
    const line = STEPS[event.step](event.index, event.total)
    return event.name ? `${line} — ${event.name}` : line
  }
  if (event?.stage === 'releases') {
    return event.total > 1
      ? `Fetching the album's releases from MusicBrainz (${event.index} of ${event.total})`
      : 'Fetching the album\'s release from MusicBrainz'
  }
  return `Starting the lookup of ${trackCount} track${trackCount === 1 ? '' : 's'}…`
}
