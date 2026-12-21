// Library-wide integrity runs: the probes of integrityChecks.ts that are too
// costly for a scan, run over the library only when started from Health.
// Each is a job (jobs.ts): it shows progress, can be cancelled, and logs its
// start, finish and the problems it finds. Results are kept per track with
// the file's size and mtime, so a run skips what it already checked: a
// cancelled run picks up where it stopped.
import fs from 'fs/promises'
import type Database from 'better-sqlite3'
import type { Config } from '../config.js'
import { getDb, saveProbeResult, type TrackRow } from '../db.js'
import { getJob, startJob, type JobInfo } from '../jobs.js'
import { errorDetails, log } from '../eventLog.js'
import { isCancelled, throwIfCancelled } from '../cancel.js'
import { toLogicalTags } from '../tagKeys.js'
import { ACOUSTID_APP_KEY } from '../constants.js'
import { generateFingerprint } from '../fingerprint.js'
import { lookupAcoustID } from './acoustid.js'
import { musicbrainz, musicbrainzCredentials, MusicBrainzNotFoundError, type MBReleaseDetail } from '../musicbrainz/client.js'
import { checkLabel, healthPolicy, storedTrackHealth, type HealthPolicy } from './health.js'
import { decodeFacts, ToolMissingError } from './decodeCheck.js'
import { checkFakeLossless } from './audio-info.js'
import { runTool, PROBE_TIMEOUT_MS } from '../runTool.js'
import {
  ACOUSTID_REQUESTS_PER_SEC, DECODE_SEC_PER_TRACK, MUSICBRAINZ_REQUESTS_PER_SEC, SPECTRUM_SEC_PER_TRACK,
  INTEGRITY_CHECKS, checksOfProbe, currentProbes, integrityCheckOn, type CheckCost, type ProbeId, type ProbeRecord,
} from './integrityChecks.js'

export type RunId = 'decode' | 'spectrum' | 'acoustid' | 'musicbrainz'
export const RUN_IDS: RunId[] = ['decode', 'spectrum', 'acoustid', 'musicbrainz']

interface RunDef {
  id: RunId
  probe: ProbeId
  label: string
  /** What one item of the run is. */
  unit: 'tracks' | 'albums'
  cost: CheckCost
  /** Seconds per item, low and high; network runs: from the rate limit. */
  secPerItem: [number, number]
  /** Network runs: the service, and the requests a second it allows (one request per item). */
  service?: 'AcoustID' | 'MusicBrainz'
  ratePerSec?: number
  /** Tracks run at once. */
  workers: number
}

export const RUNS: Record<RunId, RunDef> = {
  decode: {
    id: 'decode', probe: 'decode', label: 'Full decode', unit: 'tracks', workers: 1,
    cost: { tier: 'slow', text: 'Slow: about 0.2–0.8 s per track. Reads every file in full.' },
    secPerItem: DECODE_SEC_PER_TRACK,
  },
  spectrum: {
    id: 'spectrum', probe: 'spectrum', label: 'Fake lossless (spectrum)', unit: 'tracks', workers: 1,
    cost: { tier: 'slow', text: 'Slow: about 0.5–1.5 s per FLAC or M4A track. Reads every file in full.' },
    secPerItem: SPECTRUM_SEC_PER_TRACK,
  },
  acoustid: {
    id: 'acoustid', probe: 'acoustid', label: 'AcoustID recording check', unit: 'tracks', workers: 3, service: 'AcoustID', ratePerSec: ACOUSTID_REQUESTS_PER_SEC,
    cost: { tier: 'network', text: 'Uses AcoustID: 1 request per track at about 3 requests/s (~4.6 h per 50k tracks), plus a fingerprint of each.' },
    secPerItem: [1 / ACOUSTID_REQUESTS_PER_SEC, 1 / ACOUSTID_REQUESTS_PER_SEC + 0.2],
  },
  musicbrainz: {
    id: 'musicbrainz', probe: 'musicbrainz', label: 'MusicBrainz track lengths', unit: 'albums', workers: 1, service: 'MusicBrainz', ratePerSec: MUSICBRAINZ_REQUESTS_PER_SEC,
    cost: { tier: 'network', text: 'Uses MusicBrainz: 1 request per album at 1 request/s (~3 h per 10k albums).' },
    secPerItem: [1 / MUSICBRAINZ_REQUESTS_PER_SEC, 1.2 / MUSICBRAINZ_REQUESTS_PER_SEC],
  },
}

const first = (tags: Record<string, unknown>, key: string): string => {
  const v = tags[key]
  const s = Array.isArray(v) ? v[0] : v
  return typeof s === 'string' ? s.trim().toLowerCase() : ''
}

/** One item of a run: a track, or (MusicBrainz) the tracks of one release. */
interface Item { key: string; rows: TrackRow[] }

/** The items a run would check now: those with no current result. */
function pendingItems(db: Database.Database, id: RunId): { items: Item[]; checked: number } {
  const rows = db.prepare('SELECT * FROM tracks').all() as TrackRow[]
  const fresh = (row: TrackRow) => currentProbes(row.integrity_json, row.file_size, row.file_mtime)
  let checked = 0
  const items: Item[] = []
  if (id === 'musicbrainz') {
    const albums = new Map<string, TrackRow[]>()
    for (const row of rows) {
      const release = first(toLogicalTags(JSON.parse(row.tags_json || '{}')), 'musicbrainz_releaseid')
      if (!release) continue
      albums.set(release, [...(albums.get(release) ?? []), row])
    }
    for (const [release, tracks] of albums) {
      if (tracks.every(t => fresh(t).musicbrainz?.releaseId === release)) checked++
      else items.push({ key: release, rows: tracks })
    }
    return { items, checked }
  }
  for (const row of rows) {
    if (id === 'spectrum' && !['flac', 'm4a'].includes(row.format)) continue
    let done: boolean
    if (id === 'acoustid') {
      const recording = first(toLogicalTags(JSON.parse(row.tags_json || '{}')), 'musicbrainz_recordingid')
      if (!recording) continue
      done = fresh(row).acoustid?.recordingId === recording
    } else {
      const rec = fresh(row)[RUNS[id].probe]
      done = rec !== undefined && !rec.recheck
    }
    if (done) checked++
    else items.push({ key: row.path, rows: [row] })
  }
  return { items, checked }
}

export interface RunPlan {
  id: RunId
  label: string
  unit: 'tracks' | 'albums'
  cost: CheckCost
  /** The checks this run feeds, and whether each is on. */
  checks: Array<{ id: string; label: string; enabled: boolean }>
  /** Whether any of its checks is on: a run with none on can't start. */
  enabled: boolean
  /** Items to check now, and items already checked (unchanged since). */
  pending: number
  checked: number
  /** Tracks in the pending items. */
  pendingTracks: number
  /** Network runs: requests the pending items need, the service and its rate limit. */
  requests?: number
  service?: string
  ratePerSec?: number
  /** CPU runs: seconds per item, low and high. */
  secPerItem?: [number, number]
  /** Seconds the pending items should take: low and high. */
  estimateSec: [number, number]
  /** The latest job of this run, if any. */
  job: JobInfo | null
}

const latestRunJob = new Map<RunId, string>()

/** What a run would do now, with its estimate. */
export function runPlan(id: RunId, config: Config, db: Database.Database = getDb()): RunPlan {
  const def = RUNS[id]
  const { items, checked } = pendingItems(db, id)
  const checks = checksOfProbe(def.probe).map(c => ({ id: c.id, label: c.label, enabled: integrityCheckOn(c.id, config.healthChecks) }))
  const n = items.length
  const lastId = latestRunJob.get(id)
  return {
    id, label: def.label, unit: def.unit, cost: def.cost, checks,
    enabled: checks.some(c => c.enabled),
    pending: n, checked,
    pendingTracks: items.reduce((t, i) => t + i.rows.length, 0),
    ...(def.service ? { requests: n, service: def.service, ratePerSec: def.ratePerSec } : { secPerItem: def.secPerItem }),
    estimateSec: [Math.round(n * def.secPerItem[0] / def.workers), Math.round(n * def.secPerItem[1] / def.workers)],
    job: (lastId && getJob(lastId)) || null,
  }
}

/** Seconds as "about 4 h 40 min" text, for the log. */
export function durationText(sec: number): string {
  if (sec < 90) return `${Math.max(1, Math.round(sec))} s`
  const min = Math.round(sec / 60)
  if (min < 90) return `${min} min`
  const h = Math.floor(min / 60)
  return `${h} h${min % 60 ? ` ${min % 60} min` : ''}`
}

export class RunRefusedError extends Error {
  readonly statusCode = 409
}

/** The state a run reports while it goes. */
export interface RunState { run: RunId; problems: number; failed: number; estimateSec: [number, number] }

/** Probes one item and stores its results. */
type ItemProbe = (item: Item, config: Config) => Promise<void>

async function statStamp(filePath: string): Promise<Pick<ProbeRecord, 'size' | 'mtime'>> {
  const st = await fs.stat(filePath)
  return { size: st.size, mtime: Math.floor(st.mtimeMs / 1000) }
}

/** The outside services a run uses; tests pass fakes. */
export interface RunServices {
  fingerprint: (filePath: string, fpcalcBin: string) => Promise<{ fingerprint: string; duration: number }>
  lookupAcoustID: (fingerprint: string, duration: number) => ReturnType<typeof lookupAcoustID>
  getRelease: (releaseId: string, config: Config) => Promise<MBReleaseDetail>
}

const realServices: RunServices = {
  fingerprint: generateFingerprint,
  lookupAcoustID: (fingerprint, duration) => lookupAcoustID(fingerprint, duration, ACOUSTID_APP_KEY),
  getRelease: (releaseId, config) => musicbrainz.getRelease(releaseId, musicbrainzCredentials(config)),
}

const PROBES: Record<RunId, (policy: HealthPolicy, services: RunServices) => ItemProbe> = {
  decode: policy => async (item, config) => {
    const row = item.rows[0]
    const stamp = await statStamp(row.path)
    const facts = await decodeFacts(row.path, { ffmpeg: config.bins.ffmpeg, flac: config.bins.flac })
    saveProbeResult(getDb(), row.path, 'decode', { ...stamp, at: Date.now(), ...facts }, policy)
  },
  spectrum: policy => async (item, config) => {
    const row = item.rows[0]
    const stamp = await statStamp(row.path)
    let codec: string | null = null
    if (row.format === 'm4a') {
      const { stdout } = await runTool(config.bins.ffprobe, ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', row.path], { timeoutMs: PROBE_TIMEOUT_MS, file: row.path })
      codec = stdout.trim()
      if (codec !== 'alac') {
        saveProbeResult(getDb(), row.path, 'spectrum', { ...stamp, at: Date.now(), cutoffHz: null, dropDb: 0, skipped: 'lossy codec' }, policy)
        return
      }
    }
    const minDropDb = Number(policy.checks.integrity.fake_lossless?.minDropDb ?? 25)
    const result = await checkFakeLossless(row.path, config.bins.ffmpeg, { codec, minDropDb })
    if (result.error) throw new Error(result.error)
    saveProbeResult(getDb(), row.path, 'spectrum', { ...stamp, at: Date.now(), cutoffHz: result.cutoffHz ?? null, dropDb: result.dropDb ?? 0 }, policy)
  },
  acoustid: (policy, services) => async (item, config) => {
    const row = item.rows[0]
    const recordingId = first(toLogicalTags(JSON.parse(row.tags_json || '{}')), 'musicbrainz_recordingid')
    const stamp = await statStamp(row.path)
    const fp = await services.fingerprint(row.path, config.bins.fpcalc)
    const matches = (await services.lookupAcoustID(fp.fingerprint, fp.duration)).filter(m => m.confidence >= 0.5)
    const linked = [...new Set(matches.flatMap(m => m.recordingIds.map(r => r.toLowerCase())))]
    const result = linked.length === 0 ? 'none' : linked.includes(recordingId) ? 'match' : 'other'
    saveProbeResult(getDb(), row.path, 'acoustid', {
      ...stamp, at: Date.now(), recordingId, result, ...(result === 'other' ? { others: linked.slice(0, 3) } : {}),
    }, policy)
  },
  musicbrainz: (policy, services) => async (item, config) => {
    let release: MBReleaseDetail | null
    try {
      release = await services.getRelease(item.key, config)
    } catch (err) {
      if (!(err instanceof MusicBrainzNotFoundError)) throw err
      release = null
    }
    for (const row of item.rows) {
      const stamp = await statStamp(row.path).catch(() => null)
      if (!stamp) continue
      const tags = toLogicalTags(JSON.parse(row.tags_json || '{}'))
      const track = release ? releaseTrackOf(release, tags) : undefined
      const ms = track?.lengthMs
      saveProbeResult(getDb(), row.path, 'musicbrainz', {
        ...stamp, at: Date.now(), releaseId: item.key, expectedSec: typeof ms === 'number' ? ms / 1000 : null,
      }, policy)
    }
  },
}

/** The release track a file is: by release track ID, else recording ID, else disc and track number. */
export function releaseTrackOf(release: MBReleaseDetail, tags: Record<string, unknown>) {
  const trackId = first(tags, 'musicbrainz_releasetrackid')
  const recordingId = first(tags, 'musicbrainz_recordingid')
  const num = (key: string) => parseInt(first(tags, key), 10)
  const disc = Number.isFinite(num('discnumber')) ? num('discnumber') : 1
  const position = num('tracknumber')
  return (trackId && release.tracks.find(t => t.trackId.toLowerCase() === trackId))
    || (recordingId && release.tracks.filter(t => t.recordingId.toLowerCase() === recordingId).length === 1
      ? release.tracks.find(t => t.recordingId.toLowerCase() === recordingId) : undefined)
    || release.tracks.find(t => t.discNumber === disc && t.position === position)
}

/** The hits of a run's checks on one track, after its result was stored. */
function problemsOf(db: Database.Database, filePath: string, probe: ProbeId, policy: HealthPolicy): string[] {
  const row = db.prepare('SELECT * FROM tracks WHERE path = ?').get(filePath) as TrackRow | undefined
  if (!row) return []
  const ids = new Set(checksOfProbe(probe).map(c => c.id))
  return storedTrackHealth(row, policy).issues.filter(i => ids.has(i.key)).map(i => `${checkLabel(i.key)}: ${i.detail ?? 'failed'}`)
}

/** Logged problems per run, so a library with many does not flood the event log; the rest are counted. */
const MAX_LOGGED_PROBLEMS = 500

/**
 * Starts a run over the library. Refused (RunRefusedError) when none of its
 * checks is on, or there is nothing to check. Throws JobConflictError when
 * the same run is going.
 */
export function startIntegrityRun(id: RunId, config: Config, services: RunServices = realServices): { job: JobInfo; done: Promise<void>; plan: RunPlan } {
  const def = RUNS[id]
  const plan = runPlan(id, config)
  if (!plan.enabled) throw new RunRefusedError(`Turn on ${plan.checks.map(c => c.label).join(' or ')} in Settings → Tags → Checks first.`)
  const { items } = pendingItems(getDb(), id)
  if (items.length === 0) throw new RunRefusedError(`Nothing to check: every ${def.unit === 'albums' ? 'album' : 'track'} was checked and is unchanged since.`)
  const policy = healthPolicy(config)
  const probe = PROBES[id](policy, services)
  const label = `${def.label} (${items.length} ${def.unit})`
  const started = startJob({
    kind: 'integrity', label, paths: [config.libraryPath], access: 'read', group: `integrity-${id}`, unit: def.unit,
  }, async job => {
    const state: RunState = { run: id, problems: 0, failed: 0, estimateSec: plan.estimateSec }
    job.report(state)
    job.progress(0, items.length)
    const estimate = `${durationText(plan.estimateSec[0])}–${durationText(plan.estimateSec[1])}`
    log.info('integrity', `${def.label} started: ${items.length} ${def.unit}${plan.requests ? `, ${plan.requests} ${plan.service} requests` : ''}, estimated ${estimate}`,
      { details: { run: id, pending: items.length, checked: plan.checked, estimateSec: plan.estimateSec } })
    let done = 0
    let next = 0
    let toolMissing: Error | null = null
    const worker = async () => {
      while (next < items.length && !toolMissing) {
        throwIfCancelled(job.signal)
        const item = items[next++]
        try {
          await probe(item, config)
          for (const row of item.rows) {
            for (const problem of problemsOf(getDb(), row.path, def.probe, policy)) {
              if (++state.problems <= MAX_LOGGED_PROBLEMS) log.warn('integrity', problem, { path: row.path, details: { run: id } })
            }
          }
        } catch (err) {
          if (isCancelled(err) || job.signal.aborted) throw err
          // ffmpeg missing: every other track would fail the same way
          if (err instanceof ToolMissingError) { toolMissing = err; break }
          state.failed++
          log.warn('integrity', `${def.label}: not checked: ${(err as Error).message}`, { path: item.rows[0].path, details: { run: id, ...errorDetails(err) } })
        }
        job.progress(++done)
      }
    }
    await Promise.all(Array.from({ length: Math.min(def.workers, items.length) }, worker))
    if (toolMissing) throw toolMissing
    const more = state.problems > MAX_LOGGED_PROBLEMS ? ` (the first ${MAX_LOGGED_PROBLEMS} are logged)` : ''
    const summary = `${def.label} finished: ${done} ${def.unit} checked, ${state.problems} problem(s)${more}, ${state.failed} not checked`
    if (state.problems || state.failed) log.warn('integrity', summary, { details: { ...state } })
    else log.info('integrity', summary, { details: { ...state } })
    return state
  })
  latestRunJob.set(id, started.job.id)
  return { ...started, plan }
}

export interface RecheckResult {
  /** Tracks checked again. */
  checked: number
  /** Tracks that could not be checked, with why. */
  failed: Array<{ path: string; error: string }>
}

/**
 * Runs these checks again on these tracks, whether or not they were checked
 * since they last changed (the Fix dialog's "Re-check"). Checks with a probe
 * of their own run it; checks taken when a file is read (track length, the
 * structure checks) read the file again with `rescan`. Only those tracks and
 * checks: an album at most, so it runs in the request.
 */
export async function recheckTracks(
  paths: string[], checkIds: string[], config: Config, rescan: (filePath: string) => Promise<void>, services: RunServices = realServices,
): Promise<RecheckResult> {
  const db = getDb()
  const rows = [...new Set(paths)].flatMap(p => (db.prepare('SELECT * FROM tracks WHERE path = ?').get(p) as TrackRow | undefined) ?? [])
  // Structure checks run when a file is read, as track length does
  const probeOf = (id: string) => INTEGRITY_CHECKS.find(c => c.id === id)?.probe
  const probes = new Set(checkIds.map(id => { const p = probeOf(id); return !p || p === 'structure' ? 'scan' : p }))
  const policy = healthPolicy(config)
  const failed = new Map<string, string>()
  const fail = (filePath: string, err: unknown) => { if (!failed.has(filePath)) failed.set(filePath, (err as Error).message) }
  const tagsOf = (row: TrackRow) => toLogicalTags(JSON.parse(row.tags_json || '{}'))
  for (const probe of probes) {
    if (probe === 'scan') {
      for (const row of rows) await rescan(row.path).catch(err => fail(row.path, err))
      continue
    }
    const id = probe as RunId
    let items: Item[]
    if (id === 'musicbrainz') {
      const byRelease = new Map<string, TrackRow[]>()
      for (const row of rows) {
        const release = first(tagsOf(row), 'musicbrainz_releaseid')
        if (release) byRelease.set(release, [...(byRelease.get(release) ?? []), row])
        else fail(row.path, new Error('No MusicBrainz release ID to compare with'))
      }
      items = [...byRelease].map(([key, tracks]) => ({ key, rows: tracks }))
    } else {
      items = rows
        .filter(row => id !== 'spectrum' || ['flac', 'm4a'].includes(row.format))
        .filter(row => id !== 'acoustid' || first(tagsOf(row), 'musicbrainz_recordingid') || (fail(row.path, new Error('No recording ID to compare with')), false))
        .map(row => ({ key: row.path, rows: [row] }))
    }
    const run = PROBES[id](policy, services)
    for (const item of items) {
      try {
        await run(item, config)
      } catch (err) {
        for (const row of item.rows) fail(row.path, err)
      }
    }
  }
  if (failed.size) log.warn('integrity', `Re-check: ${failed.size} of ${rows.length} track(s) not checked`, { details: { failed: [...failed] } })
  return { checked: rows.length - failed.size, failed: [...failed].map(([path, error]) => ({ path, error })) }
}
