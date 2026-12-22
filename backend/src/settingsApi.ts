import type { Config } from './config.js'
import path from 'path'
import { healthChecksProblem } from './pipeline/health.js'
import { IMAGE_EXTS } from './art.js'
import { normalizeTagFormats, tagFormatsProblem } from './tagFormats.js'

/** A PUT /api/settings body that can't be saved (400). */
export class SettingsError extends Error {}

/** Secrets that GET /api/settings never returns. Each gets a `<key>Set` flag instead. */
const SECRET_KEYS = ['password', 'acoustidUserKey'] as const

export type RedactedMusicbrainz = Config['musicbrainz'] & { passwordSet: boolean; acoustidUserKeySet: boolean }
export type RedactedConfig = Omit<Config, 'musicbrainz'> & { musicbrainz: RedactedMusicbrainz }

/** The config for GET /api/settings: secrets are "" and `<key>Set` says whether one is stored. */
export function redactSettings(config: Config): RedactedConfig {
  const mb = { ...(config.musicbrainz ?? {}) } as RedactedMusicbrainz
  for (const key of SECRET_KEYS) {
    mb[`${key}Set`] = typeof mb[key] === 'string' && mb[key] !== ''
    mb[key] = ''
  }
  return { ...config, musicbrainz: mb }
}

/**
 * Why a duplicates folder can't be saved, or null. It is a path inside the
 * library, whose first folder starts with a dot so scans skip it.
 */
export function duplicatesFolderProblem(value: unknown): string | null {
  if (typeof value !== 'string' || value.trim() === '') return 'duplicatesFolder must be a folder name'
  if (/[\0\r\n]/.test(value) || path.isAbsolute(value) || value.includes('\\')) return 'duplicatesFolder must be a path inside the library, like .graffiti-duplicates'
  const parts = value.split('/').filter(Boolean)
  if (parts.some(p => p === '.' || p === '..')) return 'duplicatesFolder must not contain . or .. folders'
  if (!parts[0].startsWith('.')) return 'duplicatesFolder must start with a dot (like .graffiti-duplicates), so library scans skip it'
  return null
}

const BARE_COMMAND = /^[A-Za-z0-9_][A-Za-z0-9._+-]*$/

/** Why `bins` can't be saved, or null. Each value must be a bare command name or an absolute path. */
export function binsProblem(bins: unknown): string | null {
  if (!bins || typeof bins !== 'object' || Array.isArray(bins)) return 'bins must be an object'
  for (const [key, value] of Object.entries(bins)) {
    if (typeof value !== 'string') return `bins.${key} must be a string`
    if (/[\r\n\0]/.test(value)) return `bins.${key} must not contain newlines or NUL`
    if (!BARE_COMMAND.test(value) && !value.startsWith('/')) {
      return `bins.${key} must be a command name (like "ffmpeg") or an absolute path`
    }
  }
  return null
}

/**
 * The config to save for a PUT /api/settings body. A secret sent as "" keeps
 * the stored value, unless its `<key>Set` flag is false, which clears it.
 */
export function settingsFromUpdate(body: unknown, stored: Config): Config {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new SettingsError('settings must be a JSON object')
  const update = body as Partial<Config> & { musicbrainz?: Partial<RedactedMusicbrainz> }

  if (update.bins !== undefined) {
    const problem = binsProblem(update.bins)
    if (problem) throw new SettingsError(problem)
  }

  if (update.folderArtFileName !== undefined) {
    const name = update.folderArtFileName
    if (typeof name !== 'string' || name === '' || name !== path.basename(name) || name.startsWith('.') || !IMAGE_EXTS.has(path.extname(name).toLowerCase())) {
      throw new SettingsError(`folderArtFileName must be a file name ending in ${[...IMAGE_EXTS].join(', ')}`)
    }
  }
  for (const key of ['folderImageCountsAsCover', 'saveArtToFolder', 'searchArtOnOpen', 'fetchArtOnAccept', 'itunesArt'] as const) {
    if (update[key] !== undefined && typeof update[key] !== 'boolean') throw new SettingsError(`${key} must be true or false`)
  }
  if (update.coverArtSize !== undefined && !['original', '1200', '500'].includes(update.coverArtSize)) {
    throw new SettingsError('coverArtSize must be original, 1200 or 500')
  }
  if (update.itunesCountry !== undefined) {
    if (typeof update.itunesCountry !== 'string' || !/^[A-Za-z]{2}$/.test(update.itunesCountry)) throw new SettingsError('itunesCountry must be a two-letter country code, like US')
    update.itunesCountry = update.itunesCountry.toUpperCase()
  }

  if (update.duplicatesFolder !== undefined) {
    const problem = duplicatesFolderProblem(update.duplicatesFolder)
    if (problem) throw new SettingsError(problem)
  }

  const checksProblem = healthChecksProblem(update.healthChecks)
  if (checksProblem) throw new SettingsError(checksProblem)
  const formatsProblem = tagFormatsProblem(update.tagFormats)
  if (formatsProblem) throw new SettingsError(formatsProblem)

  const sent: Partial<RedactedMusicbrainz> = update.musicbrainz && typeof update.musicbrainz === 'object' ? update.musicbrainz : {}
  const mb: Record<string, unknown> = { ...stored.musicbrainz, ...sent }
  for (const key of SECRET_KEYS) {
    const value = sent[key]
    if (typeof value === 'string' && value !== '') mb[key] = value
    else if (sent[`${key}Set`] === false) mb[key] = ''
    else mb[key] = stored.musicbrainz?.[key] ?? ''
    delete mb[`${key}Set`]
  }

  return {
    ...stored, ...update, musicbrainz: mb as Config['musicbrainz'], bins: update.bins ?? stored.bins,
    ...(update.tagFormats !== undefined ? { tagFormats: normalizeTagFormats({ ...stored.tagFormats, ...update.tagFormats }) } : {}),
  }
}
