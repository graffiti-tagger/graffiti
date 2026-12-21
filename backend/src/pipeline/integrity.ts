// The integrity step of processing (inbox files): the checks of the
// integrity list (integrityChecks.ts) that need no network, run on the file.
// With "Decodes cleanly" on (the default), every format is decoded in full:
// a decode error stops processing; the other checks' hits are warnings.
// With it off, ffprobe must at least read the file.
import type { Config } from '../config.js'
import { runTool, PROBE_TIMEOUT_MS } from '../runTool.js'
import { isCancelled } from '../cancel.js'
import { healthPolicy, type TrackFacts } from './health.js'
import { checksOfProbe, probeWanted, type Probes } from './integrityChecks.js'
import { decodeFacts, ToolMissingError } from './decodeCheck.js'
import { structureFacts } from './structureChecks.js'
import { currentTagFormats } from '../tagFormats.js'

export interface IntegrityResult {
  ok: boolean
  message?: string
  /** The checker itself (ffmpeg/ffprobe) is missing; the file may be fine. */
  toolMissing?: boolean
  /** Hits of the other checks, as "Label: detail". */
  warnings?: string[]
}

type Bins = Pick<Config['bins'], 'ffprobe' | 'ffmpeg'> & { flac?: string }

/** ffprobe must read the file without errors (the check when the full decode is off). */
export async function probeParses(filePath: string, ffprobe: string): Promise<IntegrityResult> {
  try {
    const { stderr } = await runTool(ffprobe, [
      '-v', 'error',
      '-show_entries', 'format=duration',
      '-of', 'default=noprint_wrappers=1',
      filePath,
    ], { timeoutMs: PROBE_TIMEOUT_MS, file: filePath })
    if (stderr.trim()) return { ok: false, message: stderr.trim().split('\n')[0] }
    return { ok: true }
  } catch (e: unknown) {
    if (isCancelled(e)) throw e
    const err = e as NodeJS.ErrnoException & { stderr?: string }
    if (err.code === 'ENOENT') return { ok: false, toolMissing: true, message: 'ffprobe not found. Check Settings > Backend Tools' }
    return { ok: false, message: (err.stderr?.trim() || err.message).split('\n')[0] }
  }
}

/**
 * The integrity checks for a file being processed. `healthChecks` is
 * config.healthChecks; omitted, every check has its default (decode on).
 */
export async function checkIntegrity(filePath: string, bins: Bins, healthChecks?: unknown): Promise<IntegrityResult> {
  const policy = healthPolicy({ healthChecks })
  if (!probeWanted('decode', healthChecks)) {
    const parsed = await probeParses(filePath, bins.ffprobe)
    return parsed.ok ? { ...parsed, warnings: await structureWarnings(filePath, policy, healthChecks) } : parsed
  }
  const stamp = { size: 0, mtime: 0, at: Date.now() }
  let probes: Probes
  try {
    probes = { decode: { ...stamp, ...(await decodeFacts(filePath, bins)) } }
  } catch (err) {
    if (err instanceof ToolMissingError) return { ok: false, toolMissing: true, message: err.message }
    throw err
  }
  const facts: TrackFacts = { pictureTypes: null, probes }
  const decodeCheck = checksOfProbe('decode').find(c => c.id === 'decode')!
  if (policy.checks.integrity.decode?.enabled && decodeCheck.applies(facts)) {
    const problem = decodeCheck.test(facts, policy.checks.integrity.decode)
    if (problem) return { ok: false, message: problem.replace(/^Decode error: /, '') }
  }
  const warnings: string[] = []
  for (const check of checksOfProbe('decode')) {
    const settings = policy.checks.integrity[check.id]
    if (check.id === 'decode' || !settings?.enabled || !check.applies(facts)) continue
    const hit = check.test(facts, settings)
    if (hit) warnings.push(`${check.issueTitle}: ${hit}`)
  }
  warnings.push(...await structureWarnings(filePath, policy, healthChecks))
  return { ok: true, warnings }
}

/** The structure checks' hits (MP3 CRC, FLAC MD5, M4A boxes), as warnings. */
async function structureWarnings(filePath: string, policy: ReturnType<typeof healthPolicy>, healthChecks: unknown): Promise<string[]> {
  if (!probeWanted('structure', healthChecks)) return []
  const on = (id: string) => policy.checks.integrity[id]?.enabled === true
  let probes: Probes
  try {
    probes = { structure: { size: 0, mtime: 0, at: Date.now(), ...(await structureFacts(filePath, { mp3: on('mp3_crc'), flacMd5: on('flac_md5'), m4a: on('m4a_structure'), tagFormats: on('tag_formats') })) } }
  } catch {
    return []
  }
  const facts: TrackFacts = { pictureTypes: null, probes, tagFormats: currentTagFormats() }
  const out: string[] = []
  for (const check of checksOfProbe('structure')) {
    if (!on(check.id) || !check.applies(facts)) continue
    const hit = check.test(facts, policy.checks.integrity[check.id])
    if (hit) out.push(`${check.issueTitle}: ${hit}`)
  }
  return out
}
