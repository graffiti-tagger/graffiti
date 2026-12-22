import { randomUUID } from 'crypto'
import fs from 'fs/promises'
import os from 'os'
import path from 'path'
import { errorDetails, log } from './eventLog.js'
import { normalizeHealthChecks, type HealthChecks } from './pipeline/health.js'
import { normalizeTagFormats, type TagFormatPrefs } from './tagFormats.js'

export interface Config {
  libraryPath: string
  inboxPath: string
  watchFolders: boolean
  watchIntervalSec: number
  pathTemplate: string
  lowercaseExtension: boolean
  padTrackNumber: boolean
  musicbrainz: {
    username: string
    password: string
    acoustidUserKey: string
  }
  bins: {
    metaflac: string
    vorbiscomment: string
    AtomicParsley: string
    fpcalc: string
    rsgain: string
    ffprobe: string
    ffmpeg: string
    /** flac -t: the full decode check of FLAC files, with their MD5. */
    flac: string
  }
  batchFlac: boolean
  /** Default for the "Auto-process after adding" box in Add Music. Only the UI reads it. */
  autoProcess: boolean
  replaygainStandard: 'r128' | 'legacy'
  acoustidConfidenceThreshold: number
  /** Tag policy: tags, and art types (cover_art, art_*), each mandatory, optional or ignored. */
  tagSettings?: Record<string, 'mandatory' | 'optional' | 'ignored'>
  /** Health checks other than tags and art: integrity and album checks (see pipeline/health.ts). */
  healthChecks?: HealthChecks
  /** The tag formats wanted in each kind of file, and which value wins when two hold one (tagFormats.ts). */
  tagFormats: TagFormatPrefs
  /** A cover image in the album's folder (art.ts folderCoverRank) counts as the front cover in health. */
  folderImageCountsAsCover: boolean
  /** The name cover art is saved under as a folder image; the extension follows the image's format. */
  folderArtFileName: string
  /** The cover art step's "also save as a folder image" box starts ticked. */
  saveArtToFolder: boolean
  /** The art dialog searches every enabled online source when it opens; off: only when asked. */
  searchArtOnOpen: boolean
  /** Accepting a reviewed match adds the release's front cover to tracks without one. */
  fetchArtOnAccept: boolean
  /** The Cover Art Archive size downloaded for embedding: 'original' or the longest side in pixels. */
  coverArtSize: 'original' | '1200' | '500'
  /** Apple's iTunes Search API as a cover art source (off by default). */
  itunesArt: boolean
  /** The iTunes store searched: an ISO 3166 two-letter country code. */
  itunesCountry: string
  /** Lowest level stored in the event log: debug, info, warn or error. */
  logLevel: 'debug' | 'info' | 'warn' | 'error'
  /**
   * Where duplicate tracks are moved, relative to the library: a folder whose
   * name starts with a dot, so scans skip it. Files keep their path under it.
   */
  duplicatesFolder: string
}

const DEFAULTS: Config = {
  libraryPath: process.env.GT_LIBRARY_PATH || path.join(os.homedir(), 'Music'),
  inboxPath: process.env.GT_INBOX_PATH || path.join(os.homedir(), 'Music', '_inbox'),
  watchFolders: false,
  watchIntervalSec: 15,
  logLevel: 'info',
  pathTemplate: '%albumartist%/%album% (%date%)/[%disc%-]%tracknumber% - %title%.%extension%',
  lowercaseExtension: true,
  padTrackNumber: true,
  musicbrainz: {
    username: '',
    password: '',
    acoustidUserKey: '',
  },
  bins: {
    metaflac: 'metaflac',
    vorbiscomment: 'vorbiscomment',
    AtomicParsley: 'AtomicParsley',
    fpcalc: 'fpcalc',
    rsgain: 'rsgain',
    ffprobe: 'ffprobe',
    ffmpeg: 'ffmpeg',
    flac: 'flac',
  },
  batchFlac: true,
  autoProcess: false,
  replaygainStandard: 'r128',
  acoustidConfidenceThreshold: 0.85,
  tagSettings: {
    title:           'mandatory',
    artist:          'mandatory',
    albumartist:     'mandatory',
    album:           'mandatory',
    tracknumber:     'mandatory',
    date:            'mandatory',
    cover_art:       'mandatory',
    genre:           'optional',
    discnumber:      'optional',
    disctotal:       'optional',
    tracktotal:      'optional',
    composer:        'optional',
    lyricist:        'optional',
    conductor:       'optional',
    remixedby:       'optional',
    performer:       'optional',
    comment:         'optional',
    lyrics:          'optional',
    bpm:             'optional',
    key:             'optional',
    grouping:        'optional',
    label:           'optional',
    catalognumber:   'optional',
    isrc:            'optional',
    copyright:       'optional',
    compilation:     'optional',
    rg_track_gain:   'optional',
    rg_track_peak:   'optional',
    rg_album_gain:   'optional',
    rg_album_peak:   'optional',
    musicbrainz_recordingid:  'optional',
    musicbrainz_releaseid:    'optional',
    musicbrainz_artistid:     'optional',
    musicbrainz_releasegroupid: 'optional',
    musicbrainz_releasetrackid: 'optional',
    acoustid_id:     'optional',
    acoustid_fingerprint: 'ignored',
    encoder:         'optional',
    // Art types other than the front cover (cover_art) are not checked
    // unless set Mandatory; leaving them out means the same, so saved
    // configs need no migration.
  },
  healthChecks: normalizeHealthChecks(undefined),
  tagFormats: normalizeTagFormats(undefined),
  folderImageCountsAsCover: false,
  folderArtFileName: 'cover.jpg',
  saveArtToFolder: false,
  searchArtOnOpen: true,
  fetchArtOnAccept: true,
  coverArtSize: '1200',
  itunesArt: false,
  itunesCountry: 'US',
  duplicatesFolder: '.graffiti-duplicates',
}

function configPath(): string {
  const dir = process.env.GT_CONFIG_DIR
    ?? path.join(os.homedir(), '.config', 'graffiti-tagger')
  return path.join(dir, 'config.json')
}

// Tag policy keys renamed from mb_* to musicbrainz_*, and musicbrainz_trackid
// to musicbrainz_releasetrackid. Saved configs may still
// hold the old keys, and the shallow merge below would otherwise leave the new
// keys without a policy.
const LEGACY_TAG_SETTING_KEYS: Record<string, string> = {
  mb_recordingid:    'musicbrainz_recordingid',
  mb_releaseid:      'musicbrainz_releaseid',
  mb_artistid:       'musicbrainz_artistid',
  mb_releasegroupid: 'musicbrainz_releasegroupid',
  mb_trackid:        'musicbrainz_releasetrackid',
  // musicbrainz_trackid was the release track ID's policy; in Picard's naming
  // that name is the recording ID
  musicbrainz_trackid: 'musicbrainz_releasetrackid',
}

// The default before %disc% existed: tracks from different discs of a release
// could get the same path. A config still on it moves to the new default.
const OLD_DEFAULT_PATH_TEMPLATE = '%albumartist%/%album% (%date%)/%tracknumber% - %title%.%extension%'

function migratePathTemplate(saved: Record<string, unknown>): void {
  if (saved.pathTemplate === OLD_DEFAULT_PATH_TEMPLATE) saved.pathTemplate = DEFAULTS.pathTemplate
}

// Settings that were removed because nothing used them. Old configs may still
// have them; drop them so they aren't written back.
function dropRemovedSettings(saved: Record<string, unknown>): void {
  delete saved.backupPath
  delete saved.sanitizeChars
  // Fake lossless detection is an integrity check now (healthChecks.integrity.fake_lossless), off by default
  delete saved.fakeLosslessDetection
  const mb = saved.musicbrainz
  if (mb && typeof mb === 'object') {
    delete (mb as Record<string, unknown>).server
    delete (mb as Record<string, unknown>).port
    delete (mb as Record<string, unknown>).submitFingerprints
  }
}

function migrateTagSettings(saved: Record<string, unknown>): void {
  const tagSettings = saved.tagSettings
  if (!tagSettings || typeof tagSettings !== 'object') return
  const settings = tagSettings as Record<string, unknown>
  for (const [oldKey, newKey] of Object.entries(LEGACY_TAG_SETTING_KEYS)) {
    if (!(oldKey in settings)) continue
    if (!(newKey in settings)) settings[newKey] = settings[oldKey]
    delete settings[oldKey]
  }
}

// Folders that environment variables can set. A value from one of these is
// the user's choice, not a built-in default.
const FOLDER_ENV = { libraryPath: 'GT_LIBRARY_PATH', inboxPath: 'GT_INBOX_PATH' } as const
type Folder = keyof typeof FOLDER_ENV

// Configs that readConfig built from defaults because config.json exists but
// could not be read or parsed: the reason, and the folders that hold built-in
// defaults (not set by environment variables). Scan, rebuild and organize must
// not run on those folders.
const failedReads = new WeakMap<Config, { reason: string; builtIn: Set<Folder> }>()

/**
 * Why `folder` of `config` must not be used: config.json could not be read and
 * the folder is a built-in default. Null when the read worked or the folder
 * was set by its environment variable.
 */
export function configReadError(config: Config, folder: Folder = 'libraryPath'): string | null {
  const failed = failedReads.get(config)
  return failed?.builtIn.has(folder) ? failed.reason : null
}

// Contents of config.json already copied aside, so each bad version is
// copied and logged once, not on every read.
const copiedAside = new Set<string>()

/** Copies a config.json that cannot be parsed to config.json.corrupt-<timestamp>. */
async function keepCorruptCopy(p: string, raw: string): Promise<void> {
  if (copiedAside.has(raw)) return
  const stamp = `${p}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`
  // Two copies in the same millisecond would share a name: add a counter
  // rather than fail or overwrite the earlier copy.
  let dest = stamp
  for (let n = 1; ; n++) {
    try {
      await fs.writeFile(dest, raw, { flag: 'wx' })
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || n > 99) throw error
      dest = `${stamp}-${n}`
    }
  }
  copiedAside.add(raw)
  log.error('config', `config.json could not be parsed; a copy was saved as ${path.basename(dest)}. Default settings are in use until settings are saved; scan, rebuild and organize are disabled unless GT_LIBRARY_PATH sets the library folder.`, { path: p })
}

export async function readConfig(options: { strict?: boolean } = {}): Promise<Config> {
  const p = configPath()
  let raw: string
  try {
    raw = await fs.readFile(p, 'utf-8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ...DEFAULTS }
    if (options.strict) throw error
    log.error('config', 'config.json could not be read; default settings are in use', { path: p, details: errorDetails(error) })
    return markFailed({ ...DEFAULTS }, `${p} could not be read: ${(error as Error).message}`)
  }
  let saved: unknown
  try {
    saved = JSON.parse(raw)
  } catch (error) {
    if (options.strict) throw error
    await keepCorruptCopy(p, raw).catch(err =>
      log.error('config', 'config.json could not be parsed, and a copy could not be saved', { path: p, details: errorDetails(err) }))
    return markFailed({ ...DEFAULTS }, `${p} is not valid JSON (${(error as Error).message})`)
  }
  if (saved && typeof saved === 'object') {
    const obj = saved as Record<string, unknown>
    migrateTagSettings(obj); migratePathTemplate(obj); dropRemovedSettings(obj)
    // Checks added later, or missing parameters, get their defaults
    obj.healthChecks = normalizeHealthChecks(obj.healthChecks)
    obj.tagFormats = normalizeTagFormats(obj.tagFormats)
    // Tools added later (flac) get their default command
    if (obj.bins && typeof obj.bins === 'object') obj.bins = { ...DEFAULTS.bins, ...obj.bins }
    return { ...DEFAULTS, ...obj } as Config
  }
  return { ...DEFAULTS }
}

function markFailed(config: Config, reason: string): Config {
  const builtIn = new Set<Folder>()
  for (const [folder, env] of Object.entries(FOLDER_ENV) as [Folder, string][]) {
    const fromEnv = process.env[env]
    if (fromEnv) config[folder] = fromEnv
    else builtIn.add(folder)
  }
  failedReads.set(config, { reason: `${reason}. Fix the file or save Settings, then try again.`, builtIn })
  return config
}

/**
 * Writes config.json to a temporary file in the same folder and renames it
 * into place, so a crash or full disk never leaves a truncated file. A file
 * that cannot be parsed is copied aside first.
 */
export async function writeConfig(config: Config): Promise<void> {
  const p = configPath()
  await fs.mkdir(path.dirname(p), { recursive: true })
  const existing = await fs.readFile(p, 'utf-8').catch(() => null)
  if (existing !== null) {
    try { JSON.parse(existing) } catch { await keepCorruptCopy(p, existing) }
  }
  // Follow a symlinked config.json, and keep the file's permissions
  const target = await fs.realpath(p).catch(() => p)
  const mode = await fs.stat(target).then(st => st.mode & 0o777, () => null)
  const tmp = `${target}.${randomUUID()}.tmp`
  try {
    const handle = await fs.open(tmp, 'wx', mode ?? 0o666)
    try {
      await handle.writeFile(JSON.stringify(config, null, 2), 'utf-8')
      await handle.sync()
    } finally {
      await handle.close()
    }
    if (mode !== null) await fs.chmod(tmp, mode)
    await fs.rename(tmp, target)
  } catch (err) {
    await fs.rm(tmp, { force: true })
    throw err
  }
}
