// What a decode error means, and what to do about it. The full decode
// (decodeCheck.ts) keeps the decoder's first error line; this maps it, with
// the MD5 result and the lengths, to a cause in plain words: whether the
// audio is hurt, and the course of action.
// - repair: the audio is intact; only the container around it is wrong
//   (extra bytes before or after the audio, damaged metadata blocks, no MD5).
//   FLAC files can be repaired without touching the audio (decodeRepair.ts).
// - replace: audio frames are damaged or missing: replace or re-rip. Where
//   some audio can be kept (FLAC), a salvage that loses the damaged part is
//   offered as an option, never by default.
// - check: not enough to say; listen to it, or re-check.
// - tags: the extra bytes are a tag block of another format (ID3v1, APEv2
//   at the end of a FLAC file). That is tag data, not junk: the tag format
//   fix ("Convert tag formats…") copies its values into the FLAC's own
//   tags before removing it. Repair never removes tag data. When the user's
//   Tag formats setting keeps such blocks on FLAC files, the cause is
//   kept_tags: nothing to do, and health does not score it as damage.
// The tools are those of the Docker image: flac -t for FLAC, ffmpeg for all.
import type { DecodeFacts } from './decodeCheck.js'
import { currentProbes, type Probes } from './integrityChecks.js'
import { DEFAULT_TAG_FORMATS, type TagFormatPrefs } from '../tagFormats.js'

export type DecodeCause =
  | 'extra_data' | 'nonstandard_tags' | 'kept_tags' | 'bad_metadata' | 'md5_unset' | 'md5_mismatch' | 'truncated' | 'corrupt_frames' | 'lost_sync'
  | 'mp3_junk' | 'mp3_frames' | 'ogg_crc' | 'm4a_index' | 'aac_frames' | 'no_audio' | 'tool_failed' | 'unknown'

export interface CauseInfo {
  /** A short name for the cause. */
  title: string
  /** What happened, in plain words. */
  explanation: string
  /** Whether the audio itself is affected. */
  audio: 'intact' | 'damaged' | 'unknown'
  /** The course of action. */
  action: 'repair' | 'replace' | 'check' | 'tags' | 'none'
  actionText: string
  /** Whether a lossless repair can fix it (FLAC only). */
  repairable: boolean
  /** Whether a salvage that loses the damaged audio is worth offering (FLAC only, opt-in). */
  salvage: boolean
}

const REPLACE = 'Replace it from another copy, or re-rip it.'

export const DECODE_CAUSES: Record<DecodeCause, CauseInfo> = {
  extra_data: {
    title: 'Extra data before or after the audio',
    explanation: 'Bytes that are not part of the FLAC stream sit before or after it: zeros from a bad copy or download, or data of another kind, which may be tags. All the audio decodes.',
    audio: 'intact', action: 'repair', repairable: true, salvage: false,
    actionText: 'Repair removes only zeros after the audio; tag blocks of other formats are kept as they are, and the audio frames byte for byte. Anything else (non-zero bytes after the audio that are not a whole tag block, or bytes before the stream that are not an ID3v2 tag) may be tag data, so the preview refuses it and says why: Convert tag formats… if it is tags, otherwise look at the file by hand.',
  },
  nonstandard_tags: {
    title: 'Non-standard tags (audio intact)',
    explanation: 'After the audio there is a tag block of another format (ID3v1 or APEv2) that a tagger added. FLAC has no place for it, so the decoders read it as audio that has lost sync and report an error. All the audio decodes, and the block holds tag values.',
    audio: 'intact', action: 'tags', repairable: false, salvage: false,
    actionText: 'Convert tag formats…: the tag format fix copies its values into the FLAC\'s own tags, then removes it. If the decode still fails after that, re-check: whatever is left is junk, which Repair removes.',
  },
  kept_tags: {
    title: 'Non-standard tags, kept by your setting (audio intact)',
    explanation: 'After the audio there is a tag block of another format (ID3v1 or APEv2) that a tagger added. FLAC has no place for it, so the decoders read it as audio that has lost sync and report an error. All the audio decodes.',
    audio: 'intact', action: 'none', repairable: false, salvage: false,
    actionText: 'Your Tag formats setting keeps these tags on FLAC files, so they stay, and this is not counted as damage. The audio is fine: no action is needed. To remove them, change Settings → Tags → Tag formats, then use Convert tag formats….',
  },
  bad_metadata: {
    title: 'Damaged metadata (tags, pictures or seek table)',
    explanation: 'A metadata block at the start of the file is damaged or its length is wrong. Metadata is separate from the audio frames, which are usually untouched.',
    audio: 'intact', action: 'repair', repairable: true, salvage: false,
    actionText: 'Repair corrects wrong length fields and the last-block flag and keeps every block byte for byte; only a damaged seek table or padding is dropped (players seek without it). A damaged tag block, picture, application block or cue sheet is never dropped or rebuilt: the preview refuses it; replace the file, or repair it by hand.',
  },
  md5_unset: {
    title: 'No MD5 of the audio',
    explanation: 'The encoder did not store an MD5 of the audio, so a decode can find broken frames but cannot prove the audio is what was encoded.',
    audio: 'intact', action: 'repair', repairable: true, salvage: false,
    actionText: 'Repair: the MD5 is worked out from the decoded audio and stored. Only those 16 bytes change.',
  },
  md5_mismatch: {
    title: 'Audio does not match its MD5',
    explanation: 'Every frame decoded and passed its own checksum, but the audio as a whole does not match the MD5 the encoder stored. Either the stored MD5 is what got damaged, or the audio was altered before it was encoded.',
    audio: 'unknown', action: 'replace', repairable: false, salvage: false,
    actionText: `${REPLACE} If you have no other copy, it most likely plays fine: listen to it.`,
  },
  truncated: {
    title: 'File cut short',
    explanation: 'The file ends before the audio does: a download or copy that stopped part way. The end of the track is missing.',
    audio: 'damaged', action: 'replace', repairable: false, salvage: true,
    actionText: `${REPLACE} Salvage (optional) keeps the part that is there as a shorter, valid file.`,
  },
  corrupt_frames: {
    title: 'Damaged audio frames',
    explanation: 'Some blocks of audio failed their checksum or could not be read: bits were changed on disk or in a copy. Those samples are wrong or missing; you may hear a click or a skip.',
    audio: 'damaged', action: 'replace', repairable: false, salvage: true,
    actionText: `${REPLACE} Salvage (optional) replaces the damaged blocks with silence so the rest plays cleanly.`,
  },
  lost_sync: {
    title: 'Unreadable data in the stream',
    explanation: 'The decoder hit bytes it could not read as audio. That is either extra data before or after the audio (harmless) or damaged audio frames; the decoder\'s message alone does not tell which.',
    audio: 'unknown', action: 'check', repairable: true, salvage: true,
    actionText: 'Open Repair: its preview inspects the file and says which it is. Extra data is removed without touching the audio; damaged audio means replace or re-rip, with Salvage as an option.',
  },
  mp3_junk: {
    title: 'Data that is not MP3 frames',
    explanation: 'The decoder found bytes that are not MP3 frames. Often a partial tag or junk after the audio, which is harmless; inside the audio it means a skip.',
    audio: 'unknown', action: 'check', repairable: false, salvage: false,
    actionText: 'Listen to it. If you hear a skip or the end is missing, replace it.',
  },
  mp3_frames: {
    title: 'Damaged MP3 frames',
    explanation: 'Some MP3 frames hold data the decoder cannot use (bit errors, or a frame cut off). You may hear a click or a short gap.',
    audio: 'damaged', action: 'replace', repairable: false, salvage: false,
    actionText: REPLACE,
  },
  ogg_crc: {
    title: 'Damaged Ogg pages',
    explanation: 'A page of the Ogg stream failed its checksum, so its audio was dropped.',
    audio: 'damaged', action: 'replace', repairable: false, salvage: false,
    actionText: REPLACE,
  },
  m4a_index: {
    title: 'M4A index missing',
    explanation: 'The index of the file (the moov box) is missing, almost always because the file was cut short. Players cannot play it.',
    audio: 'damaged', action: 'replace', repairable: false, salvage: false,
    actionText: REPLACE,
  },
  aac_frames: {
    title: 'Damaged AAC frames',
    explanation: 'Some AAC frames hold data the decoder cannot use, so those frames were dropped.',
    audio: 'damaged', action: 'replace', repairable: false, salvage: false,
    actionText: REPLACE,
  },
  no_audio: {
    title: 'No audio decoded',
    explanation: 'The decoder opened the file but got no audio out of it.',
    audio: 'damaged', action: 'replace', repairable: false, salvage: false,
    actionText: REPLACE,
  },
  tool_failed: {
    title: 'Decoder stopped',
    explanation: 'The decoder timed out or stopped without saying why. The file may be fine.',
    audio: 'unknown', action: 'check', repairable: false, salvage: false,
    actionText: 'Re-check it. If it fails again, listen to it.',
  },
  unknown: {
    title: 'Other decode error',
    explanation: 'The decoder reported an error this version has no advice for. The details show its message.',
    audio: 'unknown', action: 'check', repairable: false, salvage: false,
    actionText: 'Listen to it, and replace it if it does not play right.',
  },
}

/** The decoded audio is this much shorter than the header says: cut short. */
const SHORT_BY_SEC = 0.5

const shortened = (facts: Partial<DecodeFacts>): boolean | null =>
  facts.headerSec != null && facts.decodedSec != null ? facts.decodedSec < facts.headerSec - SHORT_BY_SEC : null

const OGG = new Set(['ogg', 'oga', 'opus'])

/** The cause of a decode result, or null when it passed. format: the file's format or extension. */
export function classifyDecode(facts: Partial<DecodeFacts>, format?: string | null): DecodeCause | null {
  const fmt = (format ?? '').toLowerCase().replace(/^\./, '')
  const e = facts.error
  if (!e) {
    if (facts.md5 === 'mismatch') return 'md5_mismatch'
    if (facts.md5 === 'unset') return 'md5_unset'
    return null
  }
  // flac -t (libFLAC's error status names)
  if (/FRAME_CRC_MISMATCH|UNPARSEABLE_STREAM|ERROR_STATUS_BAD_HEADER/.test(e)) return 'corrupt_frames'
  if (/BAD_METADATA|while decoding metadata/.test(e)) return 'bad_metadata'
  if (/LOST_SYNC/.test(e)) {
    const short = shortened(facts)
    return short === null ? 'lost_sync' : short ? 'truncated' : 'extra_data'
  }
  if (/decoded no audio/.test(e)) return 'no_audio'
  if (/timed out|exited with code/.test(e)) return 'tool_failed'
  // ffmpeg; its messages are shared between decoders, so the format decides
  if (/moov atom not found/.test(e)) return 'm4a_index'
  if (fmt === 'flac') {
    if (/invalid (residual|coding type|sync code|frame header|subframe|predictor|rice)|decode_frame\(\) failed|CRC mismatch|Invalid data found/.test(e)) {
      // ffmpeg could not open it ("/path: Invalid data…", or 6.x "Error opening input…"): the header
      if (/^\/.*: Invalid data found when processing input|^Error opening input/.test(e)) return 'bad_metadata'
      // ffmpeg says the same for junk after the audio as for a damaged frame
      return shortened(facts) ? 'truncated' : 'lost_sync'
    }
  }
  if (fmt === 'mp3') {
    if (/Header missing/.test(e)) return 'mp3_junk'
    if (/backstep|overread|big_values|invalid block type|CRC mismatch|Invalid data found/.test(e)) return 'mp3_frames'
  }
  if (OGG.has(fmt) && /CRC mismatch/.test(e)) return 'ogg_crc'
  if (/Number of bands|Pulse data|Reserved bit set|channel element|Prediction is not allowed|Input buffer exhausted|TNS filter order|Sample rate index/.test(e)) return 'aac_frames'
  return 'unknown'
}

export interface FileAdvice extends Omit<CauseInfo, 'repairable'> {
  cause: DecodeCause
  /** The decoder's own line, for the details. */
  raw: string | null
  /** Whether Repair (lossless) is offered for this file. */
  repair: boolean
  /** Whether the tag format fix (Convert tag formats…) is offered for this file. */
  convert: boolean
  /** The file's format, lower case. */
  format: string
}

/** What the health-issues route needs of a track row. */
export interface AdviceRow {
  path: string
  format?: string | null
  integrity_json?: string | null
  file_size?: number | null
  file_mtime?: number | null
}

const ADVISED = new Set(['decode', 'flac_md5', 'length_mismatch'])

/** Causes that a tag block at the end of a FLAC file can give: whole audio, bytes after it. */
const TAG_LOOKALIKES = new Set<DecodeCause>(['extra_data', 'lost_sync'])

/** Whether this advice may really be a tag block at the end (FLAC): worth reading the file's last bytes for. */
export const mayBeTagBlocks = (advice: FileAdvice | undefined): boolean =>
  !!advice && TAG_LOOKALIKES.has(advice.cause) && advice.format === 'flac'

/** The tag blocks at the end of the file the scan found (the tag format check's structure probe), if it looked. */
function scannedEndTags(structure: unknown): string[] | null {
  const blocks = (structure as { tagLayout?: { blocks?: Array<{ kind?: string; at?: string }> } } | null)?.tagLayout?.blocks
  return Array.isArray(blocks) ? blocks.filter(b => b?.at === 'end').map(b => String(b.kind)) : null
}

/**
 * Whether a file's decode error is only a tag block after a FLAC file's
 * whole audio, as the scan found it, that the Tag formats setting keeps.
 * Health does not score such an error as damage.
 */
export function decodeKeptTags(probes: Probes | undefined, prefs: TagFormatPrefs): boolean {
  const layout = probes?.structure?.tagLayout
  if (prefs.flac.other !== 'keep' || layout?.container !== 'flac' || !probes?.decode) return false
  const cause = classifyDecode(probes.decode, 'flac')
  return cause !== null && TAG_LOOKALIKES.has(cause) && (scannedEndTags(probes.structure) ?? []).length > 0
}

/**
 * The advice for one track's hit of an integrity check: { advice } for the
 * decode, FLAC MD5 and length checks, {} for others or when the probe is
 * stale. Repairs are offered for FLAC files only. endTags: the kinds of tag
 * block at the end of the file, read from it (flacEndTags), when known; the
 * tag blocks the scan found are used otherwise. Either turns extra data after
 * a FLAC file's audio into non-standard tags: kept_tags when prefs (the
 * Tag formats setting) keep them on FLAC files.
 */
export function decodeAdvice(checkKey: string, row: AdviceRow, endTags?: string[] | null, prefs: TagFormatPrefs = DEFAULT_TAG_FORMATS): { advice?: FileAdvice } {
  if (!ADVISED.has(checkKey)) return {}
  const probes = currentProbes(row.integrity_json, row.file_size, row.file_mtime)
  const format = row.format ?? row.path.split('.').pop() ?? ''
  let cause: DecodeCause | null = null
  let raw: string | null = null
  if (checkKey === 'flac_md5') {
    if (probes.structure?.flacMd5 === 'unset') cause = 'md5_unset'
  } else if (probes.decode) {
    if (checkKey === 'decode') {
      cause = classifyDecode(probes.decode, format)
      raw = probes.decode.error ?? null
      if (cause === 'md5_unset') cause = null
    } else if (shortened(probes.decode)) {
      cause = 'truncated'
    }
  }
  if (!cause) return {}
  const fmt = format.toLowerCase()
  const isFlac = fmt === 'flac'
  if (isFlac && TAG_LOOKALIKES.has(cause) && (endTags ?? scannedEndTags(probes.structure) ?? []).length > 0) {
    cause = prefs.flac.other === 'keep' ? 'kept_tags' : 'nonstandard_tags'
  }
  const { repairable, ...info } = DECODE_CAUSES[cause]
  return { advice: { cause, raw, ...info, repair: repairable && isFlac, convert: cause === 'nonstandard_tags', salvage: info.salvage && isFlac, format: fmt } }
}

const files = (n: number) => `${n} file${n === 1 ? '' : 's'}`
const have = (n: number) => (n === 1 ? 'has' : 'have')

/** One line for an issue row: how many of its files need which action. null when none has advice. */
export function decodeIssueHint(advices: FileAdvice[]): string | null {
  if (!advices.length) return null
  const repair = advices.filter(a => a.action === 'repair' && a.repair).length
  const replace = advices.filter(a => a.action === 'replace').length
  const tags = advices.filter(a => a.action === 'tags').length
  const kept = advices.filter(a => a.action === 'none').length
  const other = advices.length - repair - replace - tags - kept
  const parts: string[] = []
  if (kept) parts.push(`${files(kept)} ${have(kept)} non-standard tags kept by your Tag formats setting (audio intact): no action needed`)
  if (tags) parts.push(`${files(tags)} ${have(tags)} non-standard tags (audio intact): Convert tag formats…`)
  if (repair) parts.push(`${files(repair)} can be repaired without changing the audio`)
  if (replace) parts.push(`${files(replace)} ${have(replace)} damaged audio: replace or re-rip`)
  if (other) parts.push(`${files(other)} ${other === 1 ? 'needs' : 'need'} a closer look`)
  return `${parts.join('; ')}. See each file for the cause.`
}
