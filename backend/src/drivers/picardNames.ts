// Picard's names for ID3 frames Graffiti's key table has no key for
// (picard/formats/id3.py), used when tags move between ID3 and Vorbis or
// APEv2 (pipeline/convertTagFormats.ts): TSOP in an ID3 tag becomes
// ARTISTSORT in a FLAC file, and ARTISTSORT in an APEv2 tag becomes TSOP in
// an MP3, as Picard would write them. Without this they would keep the
// frame's name (TSOP) or become a TXXX frame.
import type { Id3Version } from './id3Tag.js'

/** Frame ID -> Picard's name, which is also its Vorbis comment name (in upper case) and APEv2 name. */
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
  MVNM: 'movement',
  WCOP: 'license',
  WOAR: 'website',
}

/** Picard's name for a frame with no key of its own; undefined for others. */
export const picardName = (frameId: string): string | undefined => PICARD_FRAME_NAMES[frameId.toUpperCase()]

/** The frame Picard writes a name to, in this ID3 version; undefined for names with no frame of their own. */
export function picardFrame(name: string, version: Id3Version): string | undefined {
  const lower = name.toLowerCase()
  if (lower === 'originaldate') return version === 3 ? 'TORY' : 'TDOR'
  return Object.entries(PICARD_FRAME_NAMES).find(([id, n]) => n === lower && id !== 'TORY')?.[0]
}
