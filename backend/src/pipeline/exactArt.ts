// The front cover for a release from exact sources only: the release's own
// art on the Cover Art Archive, then (with the itunesArt setting on) Apple's
// album with the release's barcode. Never a keyword match: those are
// candidates the user must pick. Shared by fetch-missing, inbox processing
// and Refetch.
import { coverSizeSuffix, fetchCoverArt, type FetchedCover } from './coverart.js'
import { itunes, type ITunesClient } from './itunes.js'
import { CancelledError } from '../cancel.js'
import { log } from '../eventLog.js'
import type { Config } from '../config.js'

export interface ExactArt {
  data: Buffer
  mimeType: string
  source: FetchedCover['source'] | 'itunes'
  /** The Apple image URL, for source 'itunes'. */
  url?: string
}

export interface ExactArtDeps {
  fetchCoverArt: typeof fetchCoverArt
  itunes: Pick<ITunesClient, 'lookupUpc' | 'fetchArtwork'>
  /** Where an iTunes failure is reported (it never fails the caller). */
  warn?: (message: string) => void
}

export interface BarcodeSources {
  /** The file's barcode tag, as read. */
  tag?: unknown
  /** The release's barcode on MusicBrainz; asked only when needed. */
  release?: () => Promise<string | null | undefined>
}

const UPC = /^[0-9]{8,14}$/
const asUpc = (v: unknown): string | null => {
  const s = String(Array.isArray(v) ? v[0] ?? '' : v ?? '').trim()
  return UPC.test(s) ? s : null
}

const defaultDeps: ExactArtDeps = { fetchCoverArt, itunes }

/**
 * The release's front cover, or null. A Cover Art Archive failure throws,
 * as fetchCoverArt does; an iTunes failure is a warning and null.
 */
export async function fetchExactArt(
  ids: { releaseId?: string | null; releaseGroupId?: string | null },
  config: Pick<Config, 'coverArtSize' | 'itunesArt' | 'itunesCountry'>,
  barcode: BarcodeSources,
  given: Partial<ExactArtDeps> = {},
): Promise<ExactArt | null> {
  const deps = { ...defaultDeps, ...given }
  const cover = await deps.fetchCoverArt(ids, coverSizeSuffix(config.coverArtSize))
  if (cover || !config.itunesArt) return cover
  try {
    const upc = asUpc(barcode.tag) ?? asUpc(await barcode.release?.())
    const album = upc ? await deps.itunes.lookupUpc(upc, config.itunesCountry) : null
    const image = album ? await deps.itunes.fetchArtwork(album.artworkUrl100, config.coverArtSize) : null
    return image ? { data: image.data, mimeType: image.mimeType, source: 'itunes', url: image.url } : null
  } catch (e) {
    if (e instanceof CancelledError) throw e
    const message = `Apple iTunes art not fetched: ${(e as Error).message}`
    if (deps.warn) deps.warn(message)
    else log.warn('art', message, { details: { releaseId: ids.releaseId } })
    return null
  }
}

/** Where the art came from, for the event log. */
export function exactArtSource(cover: ExactArt, releaseId: string | null | undefined): Record<string, unknown> {
  return cover.source === 'itunes' ? { kind: 'itunes', url: cover.url } : { kind: 'caa', releaseId, from: cover.source }
}
