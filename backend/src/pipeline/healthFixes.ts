import { COVER_ART, DUPLICATE_TRACKS, MISSING_TRACKS, SURPLUS_TRACKS, type IssueKind } from './health.js'
import { TAG_FORMATS } from './integrityChecks.js'

// What fixes each health issue, defined once. Each issue kind gets the fix
// that addresses it and nothing else:
// - replaygain: rsgain on the album. ReplayGain tags missing, album gain
//   differs. Nothing is looked up.
// - art: the art step (another track's art, folder images, the Cover Art
//   Archive by the release ID already in the files, a file). MusicBrainz only
//   when the files have no release ID, and then only to find one.
// - musicbrainz: a MusicBrainz lookup and the release picker, for the tags a
//   release gives (MUSICBRAINZ_TAGS).
// - manual: tags MusicBrainz does not reliably give: typed in.
// - file: integrity hits. No tag fixes them: re-check the file, and per
//   check its spectrogram or a review of the match. Decode errors carry
//   advice per file (decodeErrors.ts); FLAC files can be repaired where the
//   audio is intact, or salvaged (opt-in, loses audio) where it is not.
//   Where the error is a tag block of another format after a FLAC file's
//   audio, the file gets the tag format fix (Convert tag formats…), unless
//   the Tag formats setting keeps such blocks: then nothing is to be done.
// - duplicates: copies of a track within an album. The copies side by side;
//   the user picks the one to keep, and the others are moved to the holding
//   folder (or deleted) once the user confirms the list. Never automatic.
// - surplus: files beyond the release the album's files agree on. Per file,
//   the user chooses: keep it (ignore it), move it out to the holding folder
//   (after confirming), or retag it (the release picker for that track).
//   Where a folder mixes releases: split it into one folder per release
//   (splitReleases.ts), after a preview of every move.
// - missing: track numbers of the release with no file. For information:
//   nothing fixes it here; the user can ignore it.
// - tag_formats: tag formats other than the user's preference (ID3 on FLAC,
//   ID3v2.3 where 2.4 is wanted...). Their values are moved to the preferred
//   formats and the others removed (convertTagFormats.ts), after a preview
//   of every field and conflict, and a confirmation.
// Any issue can also be ignored (healthIgnores.ts); that is not a fix.
// The health-issues route sends each issue's fix, actions and hint, and the
// groups, so the Health page, the album drawer, the Library album page and
// the Fix dialog all act on this mapping.

export type FixId = 'musicbrainz' | 'art' | 'replaygain' | 'manual' | 'duplicates' | 'surplus' | 'missing' | 'tag_formats' | 'file'

export type FixAction =
  | 'musicbrainz' // look the album up on MusicBrainz and pick the release
  | 'art' // the art step
  | 'find_release' // pick the release on MusicBrainz only to get its ID, for the Cover Art Archive
  | 'replaygain' // rsgain on the album
  | 'edit_tags' // type the tags in (album editor)
  | 'recheck' // run the check again on the files that fail it
  | 'spectrogram' // show the file's spectrogram
  | 'review_match' // review the release match (release picker), by choice
  | 'open_library' // the album in the Library
  | 'review_duplicates' // the copies side by side: pick which to keep
  | 'keep_surplus' // per file: keep it (ignore it as surplus)
  | 'move_surplus' // per file: move it to the holding folder, once confirmed
  | 'retag_surplus' // per file: the release picker for that track
  | 'split_releases' // a folder that mixes releases: one folder per release, previewed and confirmed
  | 'convert_tag_formats' // move the values to the preferred tag formats, previewed and confirmed
  | 'repair_file' // per file (FLAC): a lossless repair of what is around the audio, previewed and confirmed (decodeRepair.ts)
  | 'salvage_file' // per file (FLAC): keep the intact audio, losing the damaged part; opt-in, previewed and confirmed
  | 'convert_file_tags' // per file (FLAC): the tag format fix for a decode error that is non-standard tags (decodeErrors.ts)

/**
 * The tags a MusicBrainz release fills: what the release picker writes
 * (musicbrainz/releasePreview.ts) and Process fills on a confident match
 * (confidentMatchTags in process.ts). Genre is not one: the release picker
 * never writes it, and Process only fills it from MusicBrainz genres on a
 * confident fingerprint match, which most recordings don't have.
 */
export const MUSICBRAINZ_TAGS: readonly string[] = [
  'title', 'artist', 'albumartist', 'album', 'date',
  'tracknumber', 'tracktotal', 'discnumber', 'disctotal',
  'label', 'catalognumber', 'acoustid_id',
]

const isMusicBrainzTag = (key: string) => MUSICBRAINZ_TAGS.includes(key) || key.startsWith('musicbrainz_')
const isReplayGainTag = (key: string) => key.startsWith('rg_')

/** The fix for an issue. */
export function issueFix(issue: { kind: IssueKind; key: string }): FixId {
  switch (issue.kind) {
    case 'missing_tag':
      return isReplayGainTag(issue.key) ? 'replaygain' : isMusicBrainzTag(issue.key) ? 'musicbrainz' : 'manual'
    case 'missing_art':
      return 'art'
    case 'album_gain_differs':
      return 'replaygain'
    case DUPLICATE_TRACKS:
      return 'duplicates'
    case SURPLUS_TRACKS:
      return 'surplus'
    case MISSING_TRACKS:
      return 'missing'
    case TAG_FORMATS:
      return 'tag_formats'
    default:
      return 'file'
  }
}

// Repair, salvage and the tag format fix are offered per file, where its advice says they apply (decodeErrors.ts)
const FILE_ACTIONS: Record<string, FixAction[]> = {
  decode: ['recheck', 'repair_file', 'salvage_file', 'convert_file_tags'],
  flac_md5: ['recheck', 'repair_file'],
  length_mismatch: ['recheck', 'salvage_file'],
  fake_lossless: ['recheck', 'spectrogram'],
  acoustid_recording: ['recheck', 'review_match'],
}

const FIX_ACTIONS: Record<Exclude<FixId, 'file'>, FixAction[]> = {
  musicbrainz: ['musicbrainz'],
  art: ['art'],
  replaygain: ['replaygain'],
  manual: ['edit_tags'],
  duplicates: ['review_duplicates'],
  surplus: ['keep_surplus', 'move_surplus', 'retag_surplus'],
  missing: [],
  tag_formats: ['convert_tag_formats'],
}

/** What can be done about an issue, the main action first. */
export function issueActions(issue: { kind: IssueKind; key: string }): FixAction[] {
  const fix = issueFix(issue)
  return fix === 'file' ? FILE_ACTIONS[issue.kind] ?? ['recheck'] : FIX_ACTIONS[fix]
}

const INTEGRITY_HINTS: Record<string, string> = {
  track_length: 'The file may be damaged or cut short: re-check it, then replace or re-rip it.',
  decode: 'The file did not decode cleanly: see each file for the cause and what to do.',
  length_mismatch: 'The file is probably cut short: replace or re-rip it.',
  m4a_structure: 'The file is damaged or cut short: replace or re-rip it.',
  mp3_crc: 'Listen to it. If it was not run through mp3gain or a similar tool, replace it.',
  flac_md5: 'Repair stores the MD5, worked out from the audio; nothing else changes.',
  silent: 'Listen to it: a silent track may be intended (a hidden track), or a failed rip.',
  fake_24bit: 'The file holds 16-bit audio: a 16-bit copy loses nothing.',
  fake_lossless: 'Show its spectrogram. If the cutoff is there, look for a true lossless source.',
  acoustid_recording: 'The recording ID may be wrong: review the match and pick the release again. If the tag is right, the audio may be another recording.',
  musicbrainz_length: 'Check that the release in the tags is the one you have. A much shorter file may be cut short.',
}

/** A short hint on how to fix an issue. */
export function issueHint(issue: { kind: IssueKind; key: string }): string {
  switch (issueFix(issue)) {
    case 'replaygain':
      return issue.kind === 'album_gain_differs' ? 'Run ReplayGain (rsgain) on the whole album.' : 'Run ReplayGain (rsgain) on the album.'
    case 'art':
      return issue.key === COVER_ART
        ? 'Add the cover from another track, a folder image, the Cover Art Archive or a file.'
        : 'Add an image of this type from a folder image, the Cover Art Archive or a file.'
    case 'musicbrainz':
      return 'Look the album up on MusicBrainz, or edit the tag.'
    case 'manual':
      return 'MusicBrainz does not reliably give this tag: type it in.'
    case 'duplicates':
      return 'Compare the copies and pick the one to keep. The others go to the holding folder (or are deleted) only after you confirm.'
    case 'surplus':
      return 'For each file: keep it, move it to the holding folder, or retag it with another release.'
    case 'missing':
      return 'For information: these tracks have no file. Ignore it if you don\'t want them.'
    case 'tag_formats':
      return 'Move the values to the tag formats you prefer, then remove the others. You see every field and conflict before anything is written.'
    default:
      return INTEGRITY_HINTS[issue.kind] ?? 'Check the file, then replace or re-rip it.'
  }
}

export interface FixGroup {
  fix: FixId
  /** The issues (keys) this fix addresses, in the order given. */
  keys: string[]
  /** What can be done, the main action first. */
  actions: FixAction[]
  /** Something the user needs to know before choosing. */
  note?: string
}

const ORDER: FixId[] = ['duplicates', 'surplus', 'musicbrainz', 'art', 'replaygain', 'manual', 'tag_formats', 'missing', 'file']

export const NO_RELEASE_ID_NOTE = 'The tracks have no MusicBrainz release ID, so the Cover Art Archive can\'t be searched by it. '
  + 'Use another track\'s art, a folder image or a file; or find the release on MusicBrainz, only to get its ID.'

/**
 * The issues grouped by the fix that addresses them. hasReleaseId: whether
 * the tracks carry a MusicBrainz release (or release group) ID, which the
 * art step needs for the Cover Art Archive. mixedReleases: whether a folder
 * of theirs mixes releases, which a split can fix.
 */
export function fixGroups(issues: Array<{ kind: IssueKind; key: string }>, facts: { hasReleaseId: boolean; mixedReleases?: boolean }): FixGroup[] {
  const groups = new Map<FixId, FixGroup>()
  for (const issue of issues) {
    const fix = issueFix(issue)
    const group = groups.get(fix) ?? { fix, keys: [], actions: [] }
    group.keys.push(issue.key)
    for (const a of issueActions(issue)) if (!group.actions.includes(a)) group.actions.push(a)
    groups.set(fix, group)
  }
  const art = groups.get('art')
  if (art && !facts.hasReleaseId) {
    art.actions.push('find_release')
    art.note = NO_RELEASE_ID_NOTE
  }
  groups.get('file')?.actions.push('open_library')
  if (facts.mixedReleases) groups.get('surplus')?.actions.push('split_releases')
  return ORDER.flatMap(fix => groups.get(fix) ?? [])
}

/** Whether a MusicBrainz lookup can fix any of these issues (refetch only takes such albums). */
export function musicBrainzCanFix(issues: Array<{ kind: IssueKind; key: string }>): boolean {
  return issues.some(i => issueFix(i) === 'musicbrainz')
}
