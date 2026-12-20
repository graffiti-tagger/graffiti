import fs from 'fs/promises'
import path from 'path'
import { isSupportedAudio } from '../audioFormats.js'
import { runTool, timeoutForFiles, REPLAYGAIN_BASE_MS, REPLAYGAIN_MS_PER_MB } from '../runTool.js'

export async function runReplayGain(
  filePaths: string[],
  rsgainBin: string,
  standard: 'r128' | 'legacy'
): Promise<void> {
  if (filePaths.length === 0) return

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

/**
 * Library ReplayGain batch: which files to scan together, keyed by folder.
 * Album gain depends on every track of the album, so with scope "missing" a
 * folder with any track lacking ReplayGain is rescanned as a whole.
 */
export function libraryReplayGainGroups(
  rows: Array<{ path: string; tags_json: string }>,
  scope: 'missing' | 'all',
): Map<string, string[]> {
  const byDir = new Map<string, string[]>()
  const needsScan = new Set<string>()
  for (const r of rows) {
    const dir = path.dirname(r.path)
    if (!byDir.has(dir)) byDir.set(dir, [])
    byDir.get(dir)!.push(r.path)
    if (scope === 'all') { needsScan.add(dir); continue }
    let tags: Record<string, unknown> = {}
    try { tags = JSON.parse(r.tags_json || '{}') as Record<string, unknown> } catch { /* treat as missing */ }
    if (tags.replaygain_track_gain == null || tags.replaygain_track_gain === '') needsScan.add(dir)
  }
  for (const dir of [...byDir.keys()]) if (!needsScan.has(dir)) byDir.delete(dir)
  return byDir
}

/**
 * Batch jobs: which files to scan together for album gain, keyed by folder.
 * Every audio file in the folder is included, not only the files processed
 * now: tracks still under review, or that arrived in an earlier watcher poll,
 * belong to the same album and must share its album gain.
 */
export async function albumGainGroups(paths: string[]): Promise<Map<string, string[]>> {
  const byDir = new Map<string, string[]>()
  for (const dir of new Set(paths.map(p => path.dirname(p)))) {
    let names: string[] = []
    try { names = await fs.readdir(dir) } catch { /* fall back to the given files */ }
    const audio = names
      .filter(n => !n.startsWith('.') && isSupportedAudio(n))
      .sort()
      .map(n => path.join(dir, n))
    const given = paths.filter(p => path.dirname(p) === dir)
    byDir.set(dir, [...new Set([...audio, ...given])].sort())
  }
  return byDir
}
