import { canonicalKey, customName, otherName, type Id3Spec, type Mp4Spec } from './drivers/standardTags.js'
import { BUILT_IN_KEY_TABLES, type KeyTables } from './drivers/keyTables.js'
import { logicalTagKey } from './tagKeys.js'

// The name a tag has inside each kind of file, for showing next to its
// display name. Read from drivers/standardTags.ts, so it is always where the
// drivers read and write.

export type StorageFormat = 'vorbis' | 'id3' | 'mp4' | 'file'

export interface TagStorage {
  format: StorageFormat
  /** The file types that use this format, for display. */
  formats: string
  name: string
}

const FORMATS: Record<Exclude<StorageFormat, 'file'>, string> = { vorbis: 'FLAC/OGG', id3: 'MP3', mp4: 'M4A' }
const FREEFORM = '----:com.apple.iTunes:'

function id3Name(spec: Id3Spec): string {
  switch (spec.kind) {
    case 'text': return spec.id
    case 'number': return spec.part === 0 ? spec.id : `${spec.id} (total, after the /)`
    case 'date': return 'TDRC'
    case 'comment': return 'COMM'
    case 'lyrics': return 'USLT'
    case 'txxx': return `TXXX:${spec.desc}`
    case 'ufid': return `UFID (${spec.owner})`
    case 'people': return spec.role ? `${spec.id} (${spec.role})` : spec.id
  }
}

function mp4Name(spec: Mp4Spec): string {
  switch (spec.kind) {
    case 'atom': return spec.atom
    case 'number': return spec.part === 0 ? spec.atom : `${spec.atom} (total)`
    case 'freeform': return FREEFORM + spec.name
  }
}

/**
 * Where a tag is stored in FLAC/OGG, MP3 and M4A files, with these key
 * tables (the built-in ones, or those with the user's per-format keys). A
 * custom tag is stored under its own name in upper case, as a TXXX frame or
 * a freeform atom.
 */
export function tagStorage(key: string, tables: KeyTables = BUILT_IN_KEY_TABLES): TagStorage[] {
  const name = customName(key)
  // A "name:" key is the name the tag has in the file it was found in: a
  // Vorbis comment, a TXXX or other ID3 frame, or an M4A atom
  if (otherName(key) !== undefined) return [{ format: 'file', formats: 'In the file', name }]
  const id3 = tables.id3.spec(key)
  const mp4 = tables.mp4.spec(key)
  const vorbis = tables.vorbis.spec(key)?.[0]
  return [
    { format: 'vorbis', formats: FORMATS.vorbis, name: vorbis ?? name },
    { format: 'id3', formats: FORMATS.id3, name: id3 ? id3Name(id3) : `TXXX:${name}` },
    { format: 'mp4', formats: FORMATS.mp4, name: mp4 ? mp4Name(mp4) : FREEFORM + name },
  ]
}

/**
 * For a tag under another name ("name:musicbrainz_recordingid", read from a
 * file as MUSICBRAINZ_RECORDINGID), the logical key of the standard field
 * that name stands for. Undefined for every other key.
 */
export function alternateOf(key: string, tables: KeyTables = BUILT_IN_KEY_TABLES): string | undefined {
  const name = otherName(key)
  if (!name) return undefined
  const canonical = canonicalKey(name)
  if (!tables.id3.spec(canonical) && !tables.mp4.spec(canonical) && !tables.vorbis.spec(canonical)) return undefined
  return logicalTagKey(canonical)
}

// Default display names: the tag's Vorbis comment name (the plainest of its
// names in files), in words, so the name says what is in the file. The user
// can rename any tag in Settings. Tags with no entry here (custom tags, tags
// found under other names) are named by their key, as found.
export const DEFAULT_LABELS: Record<string, string> = {
  title: 'Title',
  artist: 'Artist',
  albumartist: 'Album Artist',
  album: 'Album',
  tracknumber: 'Track Number',
  tracktotal: 'Track Total',
  discnumber: 'Disc Number',
  disctotal: 'Disc Total',
  date: 'Date',
  genre: 'Genre',
  composer: 'Composer',
  performer: 'Performer',
  lyricist: 'Lyricist',
  conductor: 'Conductor',
  remixedby: 'Remixer',
  producer: 'Producer',
  engineer: 'Engineer',
  mixer: 'Mixer',
  comment: 'Comment',
  lyrics: 'Lyrics',
  grouping: 'Grouping',
  bpm: 'BPM',
  key: 'Key',
  mood: 'Mood',
  catalognumber: 'Catalog Number',
  barcode: 'Barcode',
  label: 'Label',
  media: 'Media',
  releasecountry: 'Release Country',
  releasestatus: 'Release Status',
  releasetype: 'Release Type',
  isrc: 'ISRC',
  copyright: 'Copyright',
  originalalbum: 'Original Album',
  originalartist: 'Original Artist',
  compilation: 'Compilation',
  rg_track_gain: 'ReplayGain Track Gain',
  rg_track_peak: 'ReplayGain Track Peak',
  rg_album_gain: 'ReplayGain Album Gain',
  rg_album_peak: 'ReplayGain Album Peak',
  musicbrainz_recordingid: 'MusicBrainz Track ID',
  musicbrainz_releaseid: 'MusicBrainz Album ID',
  musicbrainz_artistid: 'MusicBrainz Artist ID',
  musicbrainz_albumartistid: 'MusicBrainz Album Artist ID',
  musicbrainz_releasegroupid: 'MusicBrainz Release Group ID',
  musicbrainz_releasetrackid: 'MusicBrainz Release Track ID',
  acoustid_id: 'AcoustID ID',
  acoustid_fingerprint: 'AcoustID Fingerprint',
  encoder: 'Encoder',
}

/** A tag's default display name: from DEFAULT_LABELS, else its key as found. */
export const defaultLabel = (key: string): string => DEFAULT_LABELS[key] ?? customName(key)

// What the ID tags hold, in MusicBrainz's terms. The names in files come
// from Picard and don't always match: MUSICBRAINZ_TRACKID holds the
// recording ID, MUSICBRAINZ_ALBUMID the release ID.
export const ID_HOLDS: Record<string, string> = {
  musicbrainz_recordingid: 'the MusicBrainz recording ID',
  musicbrainz_releaseid: 'the MusicBrainz release ID',
  musicbrainz_artistid: 'the MusicBrainz artist ID of the track artist',
  musicbrainz_albumartistid: 'the MusicBrainz artist ID of the release artist',
  musicbrainz_releasegroupid: 'the MusicBrainz release group ID',
  musicbrainz_releasetrackid: 'the MusicBrainz track ID (the track on this release, not the recording)',
  acoustid_id: 'the AcoustID of the audio fingerprint',
}
