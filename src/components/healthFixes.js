// The fixes for health issues, as the UI offers them. Which fix addresses
// which issue is decided in one place, backend/src/pipeline/healthFixes.ts:
// POST /api/library/health-issues gives each issue its `fix`, `actions` and
// `hint`, and the issues grouped by fix (`fixes`). This file only says how
// each fix and action is shown and run, for the Fix dialog, the Health page
// and the Library album page.
import { replayGainTag } from './replayGainJob.js'

/** How each fix is shown: a title, what it does, and its main button. */
export const FIX_INFO = {
  musicbrainz: {
    title: 'MusicBrainz',
    text: 'Fingerprint the tracks and look the album up on MusicBrainz. You pick the release and the tags to write.',
  },
  art: {
    title: 'Cover art',
    text: 'From another track, a folder image, the Cover Art Archive (by the release ID in the files) or a file. Nothing is looked up on MusicBrainz.',
  },
  replaygain: {
    title: 'ReplayGain',
    text: 'Scan the whole album with rsgain and write its ReplayGain tags. Nothing is looked up.',
  },
  manual: {
    title: 'Type in',
    text: 'MusicBrainz does not reliably give these tags, so a lookup would not fill them. Type them in.',
  },
  duplicates: {
    title: 'Duplicates',
    text: 'Compare the copies side by side and pick the one to keep. The others are moved to the holding folder, or deleted, only after you confirm the list.',
  },
  surplus: {
    title: 'Surplus tracks',
    text: 'Files beyond the release the other files agree on. They may be bonus tracks you want: for each, keep it, move it to the holding folder, or retag it with its own release.',
  },
  missing: {
    title: 'Missing tracks',
    text: 'Track numbers of the release with no file, from the totals in the tags. For information: ignore it if you don\'t want them.',
  },
  tag_formats: {
    title: 'Tag formats',
    text: 'Move the values of tags in formats you don\'t want (Settings → Tags → Tag formats) to the main tag, then remove them. You see every change first; the audio is checked to be unchanged before a file is replaced.',
  },
  file: {
    title: 'Files',
    text: 'No tag fixes these: they are about the audio files. Re-check after replacing a file, or to confirm a hit. FLAC files whose audio is intact can be repaired; each repair is previewed first. Non-standard tags after the audio get Convert tag formats…, unless your Tag formats setting keeps them.',
  },
}

/** Button text per action. */
export const ACTION_LABEL = {
  musicbrainz: 'Look up on MusicBrainz…',
  art: 'Find cover art…',
  find_release: 'Find the release on MusicBrainz…',
  replaygain: 'Run ReplayGain',
  edit_tags: 'Edit tags…',
  recheck: 'Re-check',
  spectrogram: 'Show spectrogram',
  review_match: 'Review the match…',
  open_library: 'Open in Library',
  review_duplicates: 'Compare copies…',
  keep_surplus: 'Keep it',
  move_surplus: 'Move out…',
  retag_surplus: 'Retag…',
  split_releases: 'Split by release…',
  convert_tag_formats: 'Convert tag formats…',
  repair_file: 'Repair…',
  salvage_file: 'Salvage (loses audio)…',
  convert_file_tags: 'Convert tag formats…',
}

// Shown per file, not as a button of the group
const FILE_ROW_ACTIONS = new Set(['spectrogram', 'keep_surplus', 'move_surplus', 'retag_surplus', 'repair_file', 'salvage_file', 'convert_file_tags'])

/** The group's buttons, the main one first. */
export const groupButtons = group => (group?.actions ?? []).filter(a => !FILE_ROW_ACTIONS.has(a))

// Info hits are shown but not scored, and ignored issues don't count, so
// neither decides the fix
const scored = issues => (issues ?? []).filter(i => i.severity !== 'info' && !i.ignored)

/**
 * The fix to run straight away when every scored issue has it, as the Library
 * album page does: 'replaygain' (run it) or 'art' (open the art step); null
 * when the issues need the Fix dialog.
 */
export function directFix(issues) {
  const list = scored(issues)
  if (list.length === 0) return null
  const fix = list[0].fix
  return (fix === 'replaygain' || fix === 'art') && list.every(i => i.fix === fix) ? fix : null
}

/** The text of an album's fix button: what it will do. */
export function fixButtonLabel(issues, running = false) {
  const fix = directFix(issues)
  if (fix === 'replaygain') return running ? 'ReplayGain running…' : 'Run ReplayGain'
  if (fix === 'art') return 'Add cover art'
  return 'Fix…'
}

/** Whether a MusicBrainz lookup can fix any of these issues. */
export const musicBrainzCanFix = issues => (issues ?? []).some(i => i.fix === 'musicbrainz' && !i.ignored)

/** The tags a release lookup writes when it is only to find the release for the Cover Art Archive. */
export const RELEASE_ID_KEYS = ['musicbrainz_releaseid', 'musicbrainz_releasegroupid', 'musicbrainz_albumartistid']

/** The issues and their fixes for a set of tracks (POST /api/library/health-issues). */
export async function loadFixes(sendJSON, paths) {
  const data = await sendJSON('/api/library/health-issues', 'POST', { paths })
  if (!Array.isArray(data?.issues)) throw new Error('Unexpected response from /api/library/health-issues')
  return { issues: data.issues, fixes: data.fixes ?? [], tracks: data.tracks ?? [], hasReleaseId: !!data.hasReleaseId }
}

/** The files and checks a group's Re-check covers: the files that fail its checks. */
export function recheckTarget(group, tracks, paths) {
  const keys = new Set(group.keys)
  const failing = [...new Set((tracks ?? []).filter(t => keys.has(t.key)).map(t => t.path))]
  return { paths: failing.length ? failing : paths, checks: group.keys }
}

/**
 * Runs an action of a fix group. ReplayGain and Re-check are requests made
 * here; every other action opens something (`open(action)`), which the user
 * then works in. Returns a message for what was done, or null.
 *
 * ctx: { sendJSON, runJob, group, tracks, paths, replayGainPaths, open }
 * runJob(url, body, { tag }) starts a job and resolves with its result
 * (jobClient.run); without it, a plain POST.
 */
export async function runFixAction(action, ctx) {
  const runJob = ctx.runJob ?? ((url, body) => ctx.sendJSON(url, 'POST', body))
  switch (action) {
    case 'replaygain': {
      // One run over the whole album as Health counts it
      const paths = ctx.replayGainPaths ?? ctx.paths
      const result = await runJob('/api/library/replaygain', { paths, album: true }, { tag: replayGainTag(paths) })
      if (result?.warning) return result.warning
      return `ReplayGain written to ${paths.length} track${paths.length !== 1 ? 's' : ''}`
    }
    case 'recheck': {
      const target = recheckTarget(ctx.group, ctx.tracks, ctx.paths)
      const r = await runJob('/api/integrity/recheck', target)
      const failed = r?.failed ?? []
      return `Re-checked ${r?.checked ?? 0} track${r?.checked !== 1 ? 's' : ''}${failed.length ? `; ${failed.length} not checked: ${failed[0].error}` : ''}`
    }
    default:
      ctx.open(action)
      return null
  }
}

/** The surplus files of a fix group, each with what makes it surplus. */
export const surplusFiles = (group, tracks) => (tracks ?? []).filter(t => group.keys.includes(t.key) && t.key === 'surplus_tracks')

/**
 * Moves surplus files out to the holding folder, once confirm() says yes.
 * null when not confirmed; else the server's { moved, errors }.
 */
export async function moveSurplusOut(sendJSON, paths, confirm) {
  const names = paths.map(p => p.split('/').pop()).join(', ')
  if (!confirm(`Move ${names} out of the album, to the holding folder? It leaves the library; nothing is deleted.`)) return null
  return sendJSON('/api/library/surplus/move', 'POST', { paths, confirmed: true })
}
