import path from 'path'

/**
 * The formats Graffiti can tag and index: the ones the tag drivers (drivers/) handle and
 * the library scanner picks up. Ingest, the inbox watcher, the inbox listing
 * and ReplayGain grouping all use this list.
 */
export const SUPPORTED_AUDIO_EXTS: ReadonlySet<string> = new Set(['.flac', '.mp3', '.ogg', '.m4a'])

export const SUPPORTED_FORMATS_TEXT = 'FLAC, MP3, OGG and M4A'

// Common audio formats Graffiti can't tag. Ingest names them instead of
// dropping them without a word.
const UNSUPPORTED_AUDIO_EXTS: ReadonlySet<string> = new Set(['.wav', '.aif', '.aiff', '.aac', '.wma', '.opus', '.ape', '.wv', '.m4b'])

export const audioExt = (filePath: string) => path.extname(filePath).toLowerCase()
export const isSupportedAudio = (filePath: string) => SUPPORTED_AUDIO_EXTS.has(audioExt(filePath))
export const isUnsupportedAudio = (filePath: string) => UNSUPPORTED_AUDIO_EXTS.has(audioExt(filePath))

/** Raised for a file Graffiti can't tag; ingest logs it as a warning. */
export class UnsupportedFormatError extends Error {}

export function unsupportedFormatMessage(filename: string): string {
  const ext = audioExt(filename)
  return `${filename}: ${ext ? `${ext} files are` : 'files without an extension are'} not supported. Graffiti tags ${SUPPORTED_FORMATS_TEXT}`
}
