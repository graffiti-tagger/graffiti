import fs from 'fs/promises'
import path from 'path'
import { isSupportedAudio } from '../audioFormats.js'
import { driverFor } from '../drivers/index.js'
import { fileIdentifiers } from './process.js'
import { runTool, timeoutForFiles, REPLAYGAIN_BASE_MS, REPLAYGAIN_MS_PER_MB } from '../runTool.js'

/** rsgain runs at once, across every job; the rest wait their turn. */
export const RSGAIN_SLOTS = 2
let running = 0
const waiting: Array<() => void> = []

/** Waits for an rsgain slot. Gives up (throws the abort reason) when `signal` fires first. */
async function takeSlot(signal?: AbortSignal | null, onWait?: () => void): Promise<() => void> {
  if (running >= RSGAIN_SLOTS) {
    onWait?.()
    await new Promise<void>((resolve, reject) => {
      const go = () => { signal?.removeEventListener('abort', stop); resolve() }
      const stop = () => {
        const i = waiting.indexOf(go)
        if (i >= 0) waiting.splice(i, 1)
        reject(signal?.reason ?? new Error('Cancelled'))
      }
      if (signal?.aborted) { stop(); return }
      signal?.addEventListener('abort', stop, { once: true })
      waiting.push(go)
    })
  } else running++
  let released = false
  return () => {
    if (released) return
    released = true
    // The slot passes straight to the next in line, or is freed
    const next = waiting.shift()
    if (next) next()
    else running--
  }
}

/**
 * rsgain on one album's files. At most RSGAIN_SLOTS run at once; `signal`
 * cancels the wait for a slot, not a running rsgain. `onWait` is called when
 * it has to wait for a slot.
 */
export async function runReplayGain(
  filePaths: string[],
  rsgainBin: string,
  standard: 'r128' | 'legacy',
  signal?: AbortSignal | null,
  onWait?: () => void,
): Promise<void> {
  if (filePaths.length === 0) return
  const release = await takeSlot(signal, onWait)
  try {
    await runRsgain(filePaths, rsgainBin, standard)
  } finally {
    release()
  }
}

async function runRsgain(filePaths: string[], rsgainBin: string, standard: 'r128' | 'legacy'): Promise<void> {
  // -s i = scan and write ReplayGain 2.0 tags
  // -a   = calculate album gain
  const args = ['custom', '-a', '-s', 'i']
  // R128 (EBU) targets -23 LUFS; default is -18 LUFS (ReplayGain 2.0 / legacy)
  if (standard === 'r128') args.push('-l', '-23')
  args.push(...filePaths)

  // A whole album can legitimately take minutes, so the limit scales with its size.
  const timeoutMs = await timeoutForFiles(filePaths, REPLAYGAIN_BASE_MS, REPLAYGAIN_MS_PER_MB)
  // Callers log ReplayGain failures themselves. rsgain writes the tags into
  // the files in place, so a job cancel doesn't kill it: the album finishes.
  await runTool(rsgainBin, args, { timeoutMs, maxBuffer: 16 * 1024 * 1024, file: path.dirname(filePaths[0]), logTimeout: false, signal: null })
}

type Tags = Record<string, unknown>

function firstStr(tags: Tags, key: string): string {
  const v = tags[key]
  if (v == null) return ''
  return String(Array.isArray(v) ? (v[0] ?? '') : v)
}

/**
 * Splits files into albums for album gain: same folder, album artist and
 * album, like refetch. A folder in a flat inbox can hold several albums.
 * Only the album artist tag is used (not the track artist), so a compilation
 * without one stays one album. Within an album name, tracks tagged with
 * different MusicBrainz release IDs are different releases; when there is
 * only one release ID, tracks without one (still under review) belong to it.
 * Files with no tags fall back to one group per folder.
 *
 * Used where files are not yet known to be one album: the inbox, Process,
 * the library ReplayGain job, and "Run ReplayGain" on chosen files. It is
 * finer than Health's album (albumIdentity: album artist, else artist, and
 * album; no folder, no release ID), so one Health album can get several
 * album gains from it (albumSplitReasons says why). Fixing an album from
 * Health, Fix or the album page runs rsgain once over the Health album
 * instead (POST /api/library/replaygain with album: true).
 */
export function groupByAlbum(files: Array<{ path: string; tags: Tags }>): string[][] {
  const byName = new Map<string, Array<{ path: string; releaseId: string }>>()
  for (const f of files) {
    const key = [path.dirname(f.path), firstStr(f.tags, 'albumartist'), firstStr(f.tags, 'album')].join('\u0000')
    if (!byName.has(key)) byName.set(key, [])
    byName.get(key)!.push({ path: f.path, releaseId: fileIdentifiers(f.tags).releaseIds[0] ?? '' })
  }
  const groups: string[][] = []
  for (const tracks of byName.values()) {
    const releases = new Set(tracks.map(t => t.releaseId).filter(Boolean))
    if (releases.size <= 1) { groups.push(tracks.map(t => t.path)); continue }
    const byRelease = new Map<string, string[]>()
    for (const t of tracks) {
      if (!byRelease.has(t.releaseId)) byRelease.set(t.releaseId, [])
      byRelease.get(t.releaseId)!.push(t.path)
    }
    groups.push(...byRelease.values())
  }
  return groups
}

function parseTags(json: string): Tags {
  try { return JSON.parse(json || '{}') as Tags } catch { return {} }
}

/**
 * Library ReplayGain batch: which files to scan together, one group per
 * album. Album gain depends on every track of the album, so with scope
 * "missing" an album with any track lacking ReplayGain is rescanned as a whole.
 */
export function libraryReplayGainGroups(
  rows: Array<{ path: string; tags_json: string }>,
  scope: 'missing' | 'all',
): string[][] {
  const tagsByPath = new Map(rows.map(r => [r.path, parseTags(r.tags_json)]))
  const groups = groupByAlbum(rows.map(r => ({ path: r.path, tags: tagsByPath.get(r.path)! })))
  if (scope === 'all') return groups
  return groups.filter(g => g.some(p => {
    const gain = tagsByPath.get(p)!.replaygain_track_gain
    return gain == null || gain === ''
  }))
}

/** Reads a file's tags, or {} when it can't be read. */
export type ReadTags = (filePath: string) => Promise<Tags>

async function readTagsOrEmpty(readTags: ReadTags, filePath: string): Promise<Tags> {
  try { return await readTags(filePath) } catch { return {} }
}

/** These files split into albums (see groupByAlbum), reading their tags. */
export async function albumGroupsOf(paths: string[], readTags: ReadTags = p => driverFor(p).readTags(p)): Promise<string[][]> {
  const files = await Promise.all(paths.map(async p => ({ path: p, tags: await readTagsOrEmpty(readTags, p) })))
  return groupByAlbum(files)
}

/**
 * Batch jobs: which files to scan together for album gain, one group per
 * album. Every audio file of the album in the folder is included, not only
 * the files processed now: tracks still under review, or that arrived in an
 * earlier watcher poll, belong to the same album and must share its album
 * gain. Other albums in the same folder are left out.
 */
export async function albumGainGroups(paths: string[], readTags: ReadTags = p => driverFor(p).readTags(p)): Promise<string[][]> {
  const all = new Set<string>()
  for (const dir of new Set(paths.map(p => path.dirname(p)))) {
    let names: string[] = []
    try { names = await fs.readdir(dir) } catch { /* fall back to the given files */ }
    for (const n of names) if (!n.startsWith('.') && isSupportedAudio(n)) all.add(path.join(dir, n))
    for (const p of paths) if (path.dirname(p) === dir) all.add(p)
  }
  const given = new Set(paths)
  const groups = await albumGroupsOf([...all].sort(), readTags)
  return groups.filter(g => g.some(p => given.has(p)))
}

export interface AlbumSplitReason {
  kind: 'folders' | 'release_id' | 'album_artist'
  /** "1 track has a different release ID (05 Gimme Heroin (1).mp3)" */
  text: string
}

const releaseIdOf = (tags: Tags) => fileIdentifiers(tags).releaseIds[0] ?? ''
const fileNames = (paths: string[]) => {
  const names = paths.map(p => path.basename(p))
  return names.length <= 3 ? names.join(', ') : `${names.slice(0, 3).join(', ')} and ${names.length - 3} more`
}
const tracksThat = (n: number, one: string, many: string) => n === 1 ? `1 track ${one}` : `${n} tracks ${many}`

/** The files outside the largest group by `keyOf`; [] when all share one key. */
function outliers(files: Array<{ path: string; tags: Tags }>, keyOf: (f: { path: string; tags: Tags }) => string): string[] {
  const by = new Map<string, string[]>()
  for (const f of files) by.set(keyOf(f), [...(by.get(keyOf(f)) ?? []), f.path])
  if (by.size <= 1) return []
  const largest = new Set([...by.values()].sort((a, b) => b.length - a.length)[0])
  return files.map(f => f.path).filter(p => !largest.has(p))
}

/**
 * Why groupByAlbum splits these files (one Health album) into more than one
 * album, naming the tracks that differ from the rest: "1 track has a
 * different release ID (05.mp3)", "2 tracks are in another folder (...)".
 * [] when it keeps them together.
 */
export function albumSplitReasons(files: Array<{ path: string; tags: Tags }>): AlbumSplitReason[] {
  if (groupByAlbum(files).length <= 1) return []
  const reasons: AlbumSplitReason[] = []
  const folder = outliers(files, f => path.dirname(f.path))
  if (folder.length) reasons.push({ kind: 'folders', text: `${tracksThat(folder.length, 'is', 'are')} in another folder (${fileNames(folder)})` })
  // Tracks without a release ID only split off when there are two or more
  if (new Set(files.map(f => releaseIdOf(f.tags)).filter(Boolean)).size > 1) {
    const release = outliers(files, f => releaseIdOf(f.tags))
    if (release.length) reasons.push({ kind: 'release_id', text: `${tracksThat(release.length, 'has', 'have')} a different release ID (${fileNames(release)})` })
  }
  const albumArtist = outliers(files, f => firstStr(f.tags, 'albumartist'))
  if (albumArtist.length) {
    const none = files.filter(f => albumArtist.includes(f.path)).every(f => !firstStr(f.tags, 'albumartist'))
    reasons.push({ kind: 'album_artist', text: `${tracksThat(albumArtist.length, 'has', 'have')} ${none ? 'no' : 'a different'} album artist tag (${fileNames(albumArtist)})` })
  }
  return reasons
}

const sentence = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)

/**
 * One Health album whose album gain differs: what differs and why folder or
 * library ReplayGain runs split it (`detail`), and what to do (`fix`). The
 * fix for a track with another release ID or album artist is that tag, not
 * ReplayGain: a later library run would split the album again. null when
 * the album gain is the same on every track. `album_gain` as albumGainOf
 * gives it.
 */
export function albumGainExplanation(rows: Array<{ path: string; tags_json: string; album_gain: string | null }>): { detail: string; fix: string } | null {
  const missing = rows.filter(r => !r.album_gain).length
  const values = new Set(rows.map(r => r.album_gain).filter(Boolean)).size
  if (values === 0 || (values === 1 && missing === 0)) return null
  const parts = [
    ...(values > 1 ? [`${values} different album gains`] : []),
    ...(missing ? [`${missing} of ${rows.length} tracks ${missing === 1 ? 'has' : 'have'} none`] : []),
  ]
  const reasons = albumSplitReasons(rows.map(r => ({ path: r.path, tags: parseTags(r.tags_json) })))
  const why = reasons.length ? ` ${sentence(reasons.map(r => r.text).join('; '))}, so ReplayGain on a folder or the whole library splits the album.` : ''
  const tag = reasons.find(r => r.kind === 'release_id') ? 'release ID (MusicBrainz in Fix, or Refetch)'
    : reasons.find(r => r.kind === 'album_artist') ? 'album artist tag' : null
  const fix = tag ? `Set the ${tag} to match the rest of the album, then run ReplayGain on the album.` : 'Run ReplayGain (rsgain) on the whole album.'
  return { detail: `${sentence(parts.join('; '))}.${why}`, fix }
}
