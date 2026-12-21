// Where Picard puts ID3 frames Graffiti's key table has no key for, used when
// tags move between ID3 and Vorbis comments or APEv2
// (pipeline/convertTagFormats.ts): TSOP in an ID3 tag becomes ARTISTSORT in a
// FLAC file, and ARTISTSORT in an APEv2 tag becomes TSOP in an MP3, as
// Picard would write them. Without this they would keep the frame's name
// (TSOP) or become a TXXX frame.
//
// The names here are the Vorbis comment names (lower case), which are not
// always Picard's internal names: from picard/formats/id3.py (frame ->
// internal name) and vorbis.py (internal name -> Vorbis name). They differ
// for the movement: MVNM is Picard's "movement", which Vorbis and APEv2 call
// MOVEMENTNAME; MVIN ("2/4") is its movementnumber and movementtotal, Vorbis
// and APEv2 MOVEMENT and MOVEMENTTOTAL (handled by the caller). APEv2's own
// spellings (Weblink, Album Artist...) are read as these names by
// tagBlocks.ts (APE_NAMES), from picard/formats/apev2.py.
import type { Id3Version } from './id3Tag.js'

/** Frame ID -> the Vorbis comment name Picard writes it under (lower case). */
export const PICARD_FRAME_NAMES: Readonly<Record<string, string>> = {
  TIT3: 'subtitle',
  TENC: 'encodedby',
  TLAN: 'language',
  TDOR: 'originaldate',
  TORY: 'originaldate',
  TSOA: 'albumsort',
  TSOP: 'artistsort',
  TSOT: 'titlesort',
  TSO2: 'albumartistsort',
  TSOC: 'composersort',
  TSST: 'discsubtitle',
  TDRL: 'releasedate',
  MVNM: 'movementname',
  TOFN: 'originalfilename',
  WCOP: 'license',
  WOAR: 'website',
}

/** The Vorbis name Picard gives a frame with no key of its own; undefined for others. */
export const picardName = (frameId: string): string | undefined => PICARD_FRAME_NAMES[frameId.toUpperCase()]

/** The frame Picard writes a name to, in this ID3 version; undefined for names with no frame of their own. */
export function picardFrame(name: string, version: Id3Version): string | undefined {
  const lower = name.toLowerCase()
  if (lower === 'originaldate') return version === 3 ? 'TORY' : 'TDOR'
  return Object.entries(PICARD_FRAME_NAMES).find(([id, n]) => n === lower && id !== 'TORY')?.[0]
}

/**
 * Frames Picard reads, but under names that are not plain Vorbis comments of
 * the frame (GRP1 is grouping or work depending on a setting; the iTunes
 * podcast frames): not moved to Vorbis comments.
 */
export const NOT_MOVED_TO_VORBIS = new Set(['GRP1', 'PCST', 'TCAT', 'TDES', 'TGID', 'TKWD', 'WFED'])
