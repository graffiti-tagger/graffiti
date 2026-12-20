// Where each tag is stored in MP3 (ID3v2), M4A (MP4 atoms) and FLAC/OGG
// (Vorbis comments) files. The mapping follows MusicBrainz Picard
// (picard/formats/id3.py, mp4.py and vorbis.py), which the main players and
// taggers also follow.
// These are the places Graffiti's own keys are read from and written to. A
// tag stored under any other name that would read as one of those keys
// (TXXX:LYRICS, ----:com.apple.iTunes:LYRICS, MUSICBRAINZ_RECORDINGID, as
// older Graffiti versions wrote them) is a tag of its own, keyed
// "name:<name>" (see otherNameKey).
import { createRequire } from 'module'

// --- ID3 ---

export type Id3Spec =
  | { kind: 'text'; id: string }                         // a text frame
  | { kind: 'number'; id: 'TRCK' | 'TPOS'; part: 0 | 1 } // "n/total"
  | { kind: 'date' }                                     // TDRC; TYER in a file with no TDRC
  | { kind: 'comment' }                                  // COMM, empty description
  | { kind: 'lyrics' }                                   // USLT, empty description
  | { kind: 'txxx'; desc: string }                       // TXXX, description matched in any case
  | { kind: 'ufid'; owner: string }                      // UFID
  | { kind: 'people'; id: 'TIPL' | 'TMCL'; role?: string } // role/name pairs

export const MB_UFID_OWNER = 'http://musicbrainz.org'

const ID3: Record<string, Id3Spec> = {
  title:          { kind: 'text', id: 'TIT2' },
  artist:         { kind: 'text', id: 'TPE1' },
  albumartist:    { kind: 'text', id: 'TPE2' },
  album:          { kind: 'text', id: 'TALB' },
  tracknumber:    { kind: 'number', id: 'TRCK', part: 0 },
  tracktotal:     { kind: 'number', id: 'TRCK', part: 1 },
  discnumber:     { kind: 'number', id: 'TPOS', part: 0 },
  disctotal:      { kind: 'number', id: 'TPOS', part: 1 },
  date:           { kind: 'date' },
  genre:          { kind: 'text', id: 'TCON' },
  composer:       { kind: 'text', id: 'TCOM' },
  lyricist:       { kind: 'text', id: 'TEXT' },
  conductor:      { kind: 'text', id: 'TPE3' },
  remixedby:      { kind: 'text', id: 'TPE4' },
  performer:      { kind: 'people', id: 'TMCL' },
  producer:       { kind: 'people', id: 'TIPL', role: 'producer' },
  engineer:       { kind: 'people', id: 'TIPL', role: 'engineer' },
  mixer:          { kind: 'people', id: 'TIPL', role: 'mix' },
  comment:        { kind: 'comment' },
  lyrics:         { kind: 'lyrics' },
  grouping:       { kind: 'text', id: 'TIT1' },
  bpm:            { kind: 'text', id: 'TBPM' },
  key:            { kind: 'text', id: 'TKEY' },
  mood:           { kind: 'text', id: 'TMOO' },
  label:          { kind: 'text', id: 'TPUB' },
  media:          { kind: 'text', id: 'TMED' },
  isrc:           { kind: 'text', id: 'TSRC' },
  copyright:      { kind: 'text', id: 'TCOP' },
  compilation:    { kind: 'text', id: 'TCMP' },
  encoder:        { kind: 'text', id: 'TSSE' },
  originalalbum:  { kind: 'text', id: 'TOAL' },
  originalartist: { kind: 'text', id: 'TOPE' },
  catalognumber:  { kind: 'txxx', desc: 'CATALOGNUMBER' },
  barcode:        { kind: 'txxx', desc: 'BARCODE' },
  releasecountry: { kind: 'txxx', desc: 'MusicBrainz Album Release Country' },
  releasestatus:  { kind: 'txxx', desc: 'MusicBrainz Album Status' },
  releasetype:    { kind: 'txxx', desc: 'MusicBrainz Album Type' },
  replaygain_track_gain: { kind: 'txxx', desc: 'REPLAYGAIN_TRACK_GAIN' },
  replaygain_track_peak: { kind: 'txxx', desc: 'REPLAYGAIN_TRACK_PEAK' },
  replaygain_album_gain: { kind: 'txxx', desc: 'REPLAYGAIN_ALBUM_GAIN' },
  replaygain_album_peak: { kind: 'txxx', desc: 'REPLAYGAIN_ALBUM_PEAK' },
  musicbrainz_recordingid:    { kind: 'ufid', owner: MB_UFID_OWNER },
  musicbrainz_releaseid:      { kind: 'txxx', desc: 'MusicBrainz Album Id' },
  musicbrainz_artistid:       { kind: 'txxx', desc: 'MusicBrainz Artist Id' },
  musicbrainz_albumartistid:  { kind: 'txxx', desc: 'MusicBrainz Album Artist Id' },
  musicbrainz_releasegroupid: { kind: 'txxx', desc: 'MusicBrainz Release Group Id' },
  musicbrainz_releasetrackid: { kind: 'txxx', desc: 'MusicBrainz Release Track Id' },
  acoustid_id:          { kind: 'txxx', desc: 'Acoustid Id' },
  acoustid_fingerprint: { kind: 'txxx', desc: 'Acoustid Fingerprint' },
}

// --- MP4 ---

export type Mp4Spec =
  | { kind: 'atom'; atom: string; flag: string } // set with an AtomicParsley flag
  | { kind: 'number'; atom: 'trkn' | 'disk'; part: 0 | 1 }
  | { kind: 'freeform'; name: string }          // ----:com.apple.iTunes:<name>, name matched in any case

const MP4: Record<string, Mp4Spec> = {
  title:        { kind: 'atom', atom: '©nam', flag: '--title' },
  artist:       { kind: 'atom', atom: '©ART', flag: '--artist' },
  albumartist:  { kind: 'atom', atom: 'aART', flag: '--albumArtist' },
  album:        { kind: 'atom', atom: '©alb', flag: '--album' },
  tracknumber:  { kind: 'number', atom: 'trkn', part: 0 },
  tracktotal:   { kind: 'number', atom: 'trkn', part: 1 },
  discnumber:   { kind: 'number', atom: 'disk', part: 0 },
  disctotal:    { kind: 'number', atom: 'disk', part: 1 },
  date:         { kind: 'atom', atom: '©day', flag: '--year' },
  genre:        { kind: 'atom', atom: '©gen', flag: '--genre' },
  composer:     { kind: 'atom', atom: '©wrt', flag: '--composer' },
  comment:      { kind: 'atom', atom: '©cmt', flag: '--comment' },
  lyrics:       { kind: 'atom', atom: '©lyr', flag: '--lyrics' },
  grouping:     { kind: 'atom', atom: '©grp', flag: '--grouping' },
  bpm:          { kind: 'atom', atom: 'tmpo', flag: '--bpm' },
  copyright:    { kind: 'atom', atom: 'cprt', flag: '--copyright' },
  compilation:  { kind: 'atom', atom: 'cpil', flag: '--compilation' },
  encoder:      { kind: 'atom', atom: '©too', flag: '--encodingTool' },
  lyricist:     { kind: 'freeform', name: 'LYRICIST' },
  conductor:    { kind: 'freeform', name: 'CONDUCTOR' },
  remixedby:    { kind: 'freeform', name: 'REMIXER' },
  producer:     { kind: 'freeform', name: 'PRODUCER' },
  engineer:     { kind: 'freeform', name: 'ENGINEER' },
  mixer:        { kind: 'freeform', name: 'MIXER' },
  key:          { kind: 'freeform', name: 'initialkey' },
  mood:         { kind: 'freeform', name: 'MOOD' },
  label:        { kind: 'freeform', name: 'LABEL' },
  media:        { kind: 'freeform', name: 'MEDIA' },
  isrc:         { kind: 'freeform', name: 'ISRC' },
  catalognumber:  { kind: 'freeform', name: 'CATALOGNUMBER' },
  barcode:        { kind: 'freeform', name: 'BARCODE' },
  releasecountry: { kind: 'freeform', name: 'MusicBrainz Album Release Country' },
  releasestatus:  { kind: 'freeform', name: 'MusicBrainz Album Status' },
  releasetype:    { kind: 'freeform', name: 'MusicBrainz Album Type' },
  replaygain_track_gain: { kind: 'freeform', name: 'REPLAYGAIN_TRACK_GAIN' },
  replaygain_track_peak: { kind: 'freeform', name: 'REPLAYGAIN_TRACK_PEAK' },
  replaygain_album_gain: { kind: 'freeform', name: 'REPLAYGAIN_ALBUM_GAIN' },
  replaygain_album_peak: { kind: 'freeform', name: 'REPLAYGAIN_ALBUM_PEAK' },
  musicbrainz_recordingid:    { kind: 'freeform', name: 'MusicBrainz Track Id' },
  musicbrainz_releaseid:      { kind: 'freeform', name: 'MusicBrainz Album Id' },
  musicbrainz_artistid:       { kind: 'freeform', name: 'MusicBrainz Artist Id' },
  musicbrainz_albumartistid:  { kind: 'freeform', name: 'MusicBrainz Album Artist Id' },
  musicbrainz_releasegroupid: { kind: 'freeform', name: 'MusicBrainz Release Group Id' },
  musicbrainz_releasetrackid: { kind: 'freeform', name: 'MusicBrainz Release Track Id' },
  acoustid_id:          { kind: 'freeform', name: 'Acoustid Id' },
  acoustid_fingerprint: { kind: 'freeform', name: 'Acoustid Fingerprint' },
}

// --- Vorbis comments ---

// Picard writes most tags under their internal name in upper case; these are
// the exceptions. Other names Picard reads for a tag (TOTALTRACKS,
// TOTALDISCS) are tags of their own here, like any other name.
const VORBIS_EXCEPTIONS: Record<string, string[]> = {
  remixedby:  ['REMIXER'],
  musicbrainz_recordingid:    ['MUSICBRAINZ_TRACKID'],
  musicbrainz_releaseid:      ['MUSICBRAINZ_ALBUMID'],
  // Not a Picard tag; ENCODER is what encoders (ffmpeg, oggenc) write
  encoder:    ['ENCODER'],
}

const VORBIS: Record<string, string[]> = Object.fromEntries(
  Object.keys(ID3).map(key => [key, VORBIS_EXCEPTIONS[key] ?? [key.toUpperCase()]])
)

// Other names for the keys above: Graffiti's logical keys (tagKeys.ts) and
// Picard's names. Writes under these names go to the same place.
const ALIASES: Record<string, string> = {
  rg_track_gain: 'replaygain_track_gain',
  rg_track_peak: 'replaygain_track_peak',
  rg_album_gain: 'replaygain_album_gain',
  rg_album_peak: 'replaygain_album_peak',
  musicbrainz_albumid: 'musicbrainz_releaseid',
  // Picard's MUSICBRAINZ_TRACKID is the recording ID
  musicbrainz_trackid: 'musicbrainz_recordingid',
  totaltracks: 'tracktotal',
  totaldiscs: 'disctotal',
  initialkey: 'key',
  remixer: 'remixedby',
  encoded_by: 'encoder',
}

/** The key a tag is read back under, for a key being written. */
export const canonicalKey = (key: string): string => {
  const lower = key.toLowerCase()
  return ALIASES[lower] ?? lower
}

export const id3Spec = (key: string): Id3Spec | undefined => ID3[canonicalKey(key)]
export const mp4Spec = (key: string): Mp4Spec | undefined => MP4[canonicalKey(key)]
/** The Vorbis comment name of a key, in a list; undefined for custom tags. */
export const vorbisNames = (key: string): string[] | undefined => VORBIS[canonicalKey(key)]
export const vorbisEntries = Object.entries(VORBIS)
export const id3Entries = Object.entries(ID3)
export const mp4Entries = Object.entries(MP4)

/**
 * Whether a custom TXXX/freeform tag with this name would read as one of
 * Graffiti's keys (TXXX:LYRICS, ----:LYRICS...). Such a tag is keyed
 * otherNameKey(name) instead.
 */
export const isKnownKey = (name: string, format: 'id3' | 'mp4' | 'vorbis'): boolean =>
  (format === 'id3' ? id3Spec(name) : format === 'mp4' ? mp4Spec(name) : vorbisNames(name)) !== undefined

// A tag stored under a name that is not where Graffiti keeps the key that
// name would read as: MUSICBRAINZ_RECORDINGID next to Picard's
// MUSICBRAINZ_TRACKID, TXXX:LYRICS next to USLT. It is read, written and
// removed under its own name, like any custom tag, and never merged into the
// standard field.
const OTHER_NAME = 'name:'

/** The key for a tag stored under a name that would read as a known key. */
export const otherNameKey = (name: string): string => OTHER_NAME + name.toLowerCase()

/** The name in the file for an otherNameKey key; undefined for other keys. */
export const otherName = (key: string): string | undefined =>
  key.toLowerCase().startsWith(OTHER_NAME) ? key.slice(OTHER_NAME.length) : undefined

/** The name a custom tag (or an otherNameKey key) is stored under, in upper case. */
export const customName = (key: string): string => (otherName(key) ?? key).toUpperCase()

// --- ID3 frames with no field of their own ---

// Text and URL frames that aren't where Graffiti keeps one of its keys (TENC,
// WOAR, TYER next to TDRC, a COMM with a description...) are tags of their
// own, keyed by the frame: "name:tenc", "name:wxxx:<description>",
// "name:comm:<description>:<language>". Any other "name:" key is a TXXX frame,
// as for other custom tags.
export type Id3Other =
  | { kind: 'text'; id: string }
  | { kind: 'url'; id: string }
  | { kind: 'wxxx'; desc: string }
  | { kind: 'lang'; id: 'COMM' | 'USLT'; desc: string; lang: string }

// iTunes' grouping and movement frames are text frames without a T
const TEXT_LIKE = new Set(['GRP1', 'MVNM', 'MVIN'])

export const isId3TextId = (id: string) => (/^T[A-Z0-9]{3}$/.test(id) && id !== 'TXXX') || TEXT_LIKE.has(id)
export const isId3UrlId = (id: string) => /^W[A-Z0-9]{3}$/.test(id) && id !== 'WXXX'

/** The frame a "name:" key stands for; undefined for TXXX and other keys. */
export function id3Other(key: string): Id3Other | undefined {
  const name = otherName(key.toLowerCase())
  if (name === undefined) return undefined
  const id = name.slice(0, 4).toUpperCase()
  if (name.length === 4 && isId3TextId(id)) return { kind: 'text', id }
  if (name.length === 4 && isId3UrlId(id)) return { kind: 'url', id }
  if (name.startsWith('wxxx:')) return { kind: 'wxxx', desc: name.slice(5) }
  if (name.startsWith('comm:') || name.startsWith('uslt:')) {
    const rest = name.slice(5)
    const at = rest.lastIndexOf(':')
    if (at >= 0) return { kind: 'lang', id: id as 'COMM' | 'USLT', desc: rest.slice(0, at), lang: rest.slice(at + 1) }
  }
  return undefined
}

/** The key of a frame with no field of its own (see id3Other). */
export function id3OtherKey(o: Id3Other): string {
  switch (o.kind) {
    case 'text': case 'url': return otherNameKey(o.id)
    case 'wxxx': return otherNameKey(`wxxx:${o.desc}`)
    case 'lang': return otherNameKey(`${o.id}:${o.desc}:${o.lang}`)
  }
}

// --- MP4 atoms with no field of their own ---

// Other ilst atoms (soal, desc, tvsh, rtng...) are tags of their own, keyed
// "name:<atom>" in lower case; freeform atoms outside com.apple.iTunes are
// "name:----:<domain>:<name>". These AtomicParsley flags set an atom to the
// text it reads back as. Atoms not listed can be removed but not set.
export const MP4_ATOM_FLAGS: Record<string, string[]> = {
  desc: ['--description'],
  ldes: ['--longdesc'],
  sdes: ['--storedesc'],
  tvsh: ['--TVShowName'],
  tvnn: ['--TVNetwork'],
  tven: ['--TVEpisode'],
  tvsn: ['--TVSeasonNum'],
  tves: ['--TVEpisodeNum'],
  purd: ['--purchaseDate'],
  '©enc': ['--encodedBy'],
  keyw: ['--keyword'],
  catg: ['--category'],
  purl: ['--podcastURL'],
  egid: ['--podcastGUID'],
  apid: ['--apID'],
  sonm: ['--sortOrder', 'name'],
  soar: ['--sortOrder', 'artist'],
  soaa: ['--sortOrder', 'albumartist'],
  soal: ['--sortOrder', 'album'],
  soco: ['--sortOrder', 'composer'],
  sosn: ['--sortOrder', 'show'],
}

// --- node-id3 frames ---

// node-id3 only converts ID3v2.2 tags to v2.3 now (see id3Tag.ts). It drops
// frames it has no name for, and strips the NUL separators out of text
// frames. Teach it TCMP, and keep the separators of TIPL and TMCL.
const require = createRequire(import.meta.url)
const defs = require('node-id3/src/ID3Definitions.js') as {
  FRAME_IDENTIFIERS: Record<string, Record<string, string>>
  FRAME_INTERNAL_IDENTIFIERS: Record<string, Record<string, string>>
}
const frames = require('node-id3/src/ID3Frames.js') as Record<string, {
  create: (...args: unknown[]) => Buffer | null
  read: (buffer: Buffer, version?: number) => unknown
}>

defs.FRAME_IDENTIFIERS.v4.compilation = 'TCMP'
defs.FRAME_INTERNAL_IDENTIFIERS.v4.TCMP = 'compilation'

/** Decodes an ID3 text frame body, keeping NUL separators. */
export function decodeId3Text(body: Buffer): string {
  const enc = body[0]
  const b = body.subarray(1)
  if (enc === 0) return b.toString('latin1')
  if (enc === 3) return b.toString('utf8')
  // UTF-16: every NUL-separated string may start with its own byte order mark
  const parts: string[] = []
  let bigEndian = enc === 2
  for (let i = 0; i < b.length;) {
    let j = i
    while (j + 1 < b.length && !(b[j] === 0 && b[j + 1] === 0)) j += 2
    let part = b.subarray(i, Math.min(j, b.length))
    if (part[0] === 0xff && part[1] === 0xfe) { bigEndian = false; part = part.subarray(2) }
    else if (part[0] === 0xfe && part[1] === 0xff) { bigEndian = true; part = part.subarray(2) }
    parts.push(bigEndian ? Buffer.from(part).swap16().toString('utf16le') : part.toString('utf16le'))
    i = j + 2
  }
  return parts.join('\0')
}

for (const id of ['TIPL', 'TMCL']) {
  frames[id] = {
    create: data => frames.GENERIC_TEXT.create(id, data),
    read: buffer => decodeId3Text(buffer),
  }
}

/** Role/name pairs of a TIPL or TMCL value. */
export function peoplePairs(value: unknown): Array<[string, string]> {
  if (typeof value !== 'string') return []
  const parts = value.split('\0')
  if (parts.length % 2 === 1 && parts[parts.length - 1] === '') parts.pop()
  const pairs: Array<[string, string]> = []
  for (let i = 0; i + 1 < parts.length; i += 2) pairs.push([parts[i], parts[i + 1]])
  return pairs
}

export const joinPeople = (pairs: Array<[string, string]>): string => pairs.flat().join('\0')
