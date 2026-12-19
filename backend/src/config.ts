import fs from 'fs/promises'
import os from 'os'
import path from 'path'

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
    submitFingerprints: boolean
  }
  bins: {
    metaflac: string
    vorbiscomment: string
    AtomicParsley: string
    fpcalc: string
    rsgain: string
    ffprobe: string
    ffmpeg: string
  }
  batchFlac: boolean
  /** Default for the "Auto-process after adding" box in Add Music. Only the UI reads it. */
  autoProcess: boolean
  replaygainStandard: 'r128' | 'legacy'
  acoustidConfidenceThreshold: number
  fakeLosslessDetection: boolean
  tagSettings?: Record<string, 'mandatory' | 'optional' | 'ignored'>
  /** Lowest level stored in the event log: debug, info, warn or error. */
  logLevel: 'debug' | 'info' | 'warn' | 'error'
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
    submitFingerprints: false,
  },
  bins: {
    metaflac: 'metaflac',
    vorbiscomment: 'vorbiscomment',
    AtomicParsley: 'AtomicParsley',
    fpcalc: 'fpcalc',
    rsgain: 'rsgain',
    ffprobe: 'ffprobe',
    ffmpeg: 'ffmpeg',
  },
  batchFlac: true,
  autoProcess: true,
  replaygainStandard: 'r128',
  acoustidConfidenceThreshold: 0.85,
  fakeLosslessDetection: true,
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
    musicbrainz_trackid:      'optional',
    acoustid_id:     'optional',
    acoustid_fingerprint: 'ignored',
    encoder:         'optional',
  },
}

function configPath(): string {
  const dir = process.env.GT_CONFIG_DIR
    ?? path.join(os.homedir(), '.config', 'graffiti-tagger')
  return path.join(dir, 'config.json')
}

// Tag policy keys renamed from mb_* to musicbrainz_*. Saved configs may still
// hold the old keys, and the shallow merge below would otherwise leave the new
// keys without a policy.
const LEGACY_TAG_SETTING_KEYS: Record<string, string> = {
  mb_recordingid:    'musicbrainz_recordingid',
  mb_releaseid:      'musicbrainz_releaseid',
  mb_artistid:       'musicbrainz_artistid',
  mb_releasegroupid: 'musicbrainz_releasegroupid',
  mb_trackid:        'musicbrainz_trackid',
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
  const mb = saved.musicbrainz
  if (mb && typeof mb === 'object') {
    delete (mb as Record<string, unknown>).server
    delete (mb as Record<string, unknown>).port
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

export async function readConfig(options: { strict?: boolean } = {}): Promise<Config> {
  try {
    const raw = await fs.readFile(configPath(), 'utf-8')
    const saved = JSON.parse(raw)
    if (saved && typeof saved === 'object') { migrateTagSettings(saved); migratePathTemplate(saved); dropRemovedSettings(saved) }
    return { ...DEFAULTS, ...saved }
  } catch (error) {
    if (options.strict && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return { ...DEFAULTS }
  }
}

export async function writeConfig(config: Config): Promise<void> {
  const p = configPath()
  await fs.mkdir(path.dirname(p), { recursive: true })
  await fs.writeFile(p, JSON.stringify(config, null, 2), 'utf-8')
}
