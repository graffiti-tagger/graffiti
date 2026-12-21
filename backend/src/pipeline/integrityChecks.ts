// The integrity checks, in one list. Each is part of track health
// (pipeline/health.ts): its switch and parameters are in
// config.healthChecks.integrity, and a track it fails shows on Health.
//
// A check judges facts about the file. Most facts come from a probe: one
// pass over the file that several checks can share. Probe results are kept
// per track (tracks.integrity_json) with the file's size and mtime, and count
// only while the file is unchanged.
// - structure: read at scan, no external tool (structureChecks.ts).
// - decode: a full decode (decodeCheck.ts). Runs on new inbox files while
//   they are processed; on the library only when started from Health.
// - spectrum, acoustid, musicbrainz: only when started from Health.
// Each check says what it costs, so Settings and Health can show it.
import type { CheckDefinition, CheckSettings, TrackFacts } from './health.js'
import type { DecodeFacts } from './decodeCheck.js'
import type { StructureFacts } from './structureChecks.js'
import type { CutoffResult } from './spectrum.js'
import { DEFAULT_TAG_FORMATS, formatChanges } from '../tagFormats.js'

export type ProbeId = 'structure' | 'decode' | 'spectrum' | 'acoustid' | 'musicbrainz'

/** A probe's result for one file, as stored. */
export interface ProbeRecord {
  /** The file's size and mtime (seconds) when it was probed. */
  size: number
  mtime: number
  /** When it was probed (ms). */
  at: number
  /** The result can't be trusted (read before a fix): the file is to be checked again. */
  recheck?: true
}
export type StructureRecord = ProbeRecord & StructureFacts
export type DecodeRecord = ProbeRecord & DecodeFacts
export type SpectrumRecord = ProbeRecord & CutoffResult & { skipped?: string }
export interface AcoustidRecord extends ProbeRecord {
  /** The recording ID the file was tagged with when it was looked up. */
  recordingId: string
  /** match: AcoustID links the audio to that recording; other: only to others; none: no result. */
  result: 'match' | 'other' | 'none'
  /** Recordings AcoustID links the audio to, when result is other (a few). */
  others?: string[]
}
export interface MusicbrainzRecord extends ProbeRecord {
  releaseId: string
  /** The track's length on the release (seconds); null when it has none or the track was not found. */
  expectedSec: number | null
}

export interface Probes {
  structure?: StructureRecord
  decode?: DecodeRecord
  spectrum?: SpectrumRecord
  acoustid?: AcoustidRecord
  musicbrainz?: MusicbrainzRecord
}

/** How costly a check is. Settings shows it on each check; Health before and while a run goes. */
export interface CheckCost {
  /** fast: no real cost. slow: CPU and disk time per track. network: requests to an outside service. */
  tier: 'fast' | 'slow' | 'network'
  /** One line, e.g. "Slow: about 0.2–0.8 s per track, runs as a background job". */
  text: string
}

export type Severity = 'error' | 'warning' | 'info'

export interface HealthIntegrityCheck extends CheckDefinition {
  stage: 'health'
  /** The issue's title where a track fails it: the problem, not the check's name ("Decode errors", not "Decodes cleanly"). */
  issueTitle: string
  /** The probe whose result it judges; none: facts from the scan (track length). */
  probe?: ProbeId
  /** How to read a hit: error (damaged), warning (may be damaged, or odd), info. */
  severity: Severity
  cost: CheckCost
  /** Whether the facts it needs are known for this track. */
  applies: (facts: TrackFacts) => boolean
  /** Why this track fails, or null when it passes. Only called when it applies. */
  test: (facts: TrackFacts, settings: CheckSettings) => string | null
}

export type IntegrityCheckDefinition = HealthIntegrityCheck

/** Seconds in a duration as the drivers write it ("m:ss", "h:mm:ss" or plain seconds), or null. */
export function durationSeconds(duration: string | null | undefined): number | null {
  if (duration == null || duration.trim() === '') return null
  const parts = duration.trim().split(':')
  if (parts.some(p => !/^\d+(\.\d+)?$/.test(p))) return null
  return parts.reduce((total, p) => total * 60 + Number(p), 0)
}

const firstTag = (facts: TrackFacts, key: string): string => {
  const v = facts.tags?.[key]
  const s = Array.isArray(v) ? v[0] : v
  return typeof s === 'string' ? s.trim().toLowerCase() : ''
}

const fmtSec = (s: number) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}`

export const TRACK_LENGTH = 'track_length'
export const TAG_FORMATS = 'tag_formats'

/** Per-track costs, measured on 4-minute tracks (seconds). */
export const DECODE_SEC_PER_TRACK: [number, number] = [0.2, 0.8]
export const SPECTRUM_SEC_PER_TRACK: [number, number] = [0.5, 1.5]
/** AcoustID allows 3 requests a second. */
export const ACOUSTID_REQUESTS_PER_SEC = 3
/** MusicBrainz allows 1 request a second. */
export const MUSICBRAINZ_REQUESTS_PER_SEC = 1

const DECODE_COST: CheckCost = {
  tier: 'slow',
  text: 'Slow: about 0.2–0.8 s per track, runs as a background job. New inbox files are checked while they are processed.',
}
const SAME_DECODE = 'Slow: part of the full decode (about 0.2–0.8 s per track, background job), at no extra cost.'

export const INTEGRITY_CHECKS: IntegrityCheckDefinition[] = [
  {
    id: TRACK_LENGTH,
    stage: 'health',
    issueTitle: 'Track length unknown or too short',
    label: 'Track length',
    description: 'Flags tracks whose length is unknown, zero or below the minimum. These are often damaged or cut short.',
    severity: 'error',
    cost: { tier: 'fast', text: 'Fast, during scan.' },
    defaults: { enabled: true, minDurationSeconds: 1 },
    params: [{ key: 'minDurationSeconds', label: 'Minimum length (seconds)', min: 0 }],
    applies: facts => facts.duration !== undefined,
    test: (facts, settings) => {
      const secs = durationSeconds(facts.duration)
      if (secs === null) return 'Length unknown'
      if (secs === 0) return 'Length is zero'
      const min = Number(settings.minDurationSeconds ?? 0)
      return secs < min ? `Shorter than ${min} s` : null
    },
  },
  {
    id: 'mp3_crc',
    stage: 'health',
    issueTitle: 'MP3 audio does not match its CRC',
    probe: 'structure',
    label: 'MP3 LAME tag CRC',
    description: 'Checks MP3 audio against the CRC that LAME and ffmpeg write in the file. A mismatch means a damaged or cut-short file, or one changed by a tool such as mp3gain, so it is a warning.',
    severity: 'warning',
    cost: { tier: 'fast', text: 'Fast, during scan: reads each new or changed MP3 once (about 40 ms per track).' },
    defaults: { enabled: true },
    params: [],
    applies: facts => facts.probes?.structure?.mp3 !== undefined && facts.probes.structure.mp3.status !== 'none',
    test: facts => {
      const r = facts.probes!.structure!.mp3!
      return r.status === 'mismatch' || r.status === 'truncated' ? r.detail : null
    },
  },
  {
    id: 'flac_md5',
    stage: 'health',
    issueTitle: 'No FLAC MD5',
    probe: 'structure',
    label: 'FLAC MD5 set',
    description: 'Flags FLAC files with no MD5 of the audio in STREAMINFO. Without it a full decode can find broken frames but cannot prove the audio is what was encoded.',
    severity: 'info',
    cost: { tier: 'fast', text: 'Fast, during scan: reads the FLAC header.' },
    defaults: { enabled: true },
    params: [],
    applies: facts => facts.probes?.structure?.flacMd5 !== undefined,
    test: facts => facts.probes!.structure!.flacMd5 === 'unset' ? 'No MD5 of the audio in the file' : null,
  },
  {
    id: 'm4a_structure',
    stage: 'health',
    issueTitle: 'Damaged M4A structure',
    probe: 'structure',
    label: 'M4A structure',
    description: 'Walks the boxes of M4A files: each must fit in the file, the index (moov) must be there and point inside the file. Catches files cut short.',
    severity: 'error',
    cost: { tier: 'fast', text: 'Fast, during scan: reads the box headers and the index.' },
    defaults: { enabled: true },
    params: [],
    applies: facts => facts.probes?.structure !== undefined && 'm4a' in facts.probes.structure,
    test: facts => facts.probes!.structure!.m4a ?? null,
  },
  {
    id: TAG_FORMATS,
    stage: 'health',
    issueTitle: 'Tag formats don\'t match your preference',
    probe: 'structure',
    label: 'Tag formats',
    description: 'Flags files whose tag formats differ from your preference (Settings → Tags → Tag formats). By default: ID3 or APEv2 tags on FLAC and Ogg files, which are not part of either format; '
      + 'MP3 files with an ID3v2 version other than 2.4, or with ID3v1 or APEv2 tags. The fix moves their values to the formats you prefer.',
    severity: 'warning',
    cost: { tier: 'fast', text: 'Fast, during scan: reads the first and last bytes of each new or changed file.' },
    defaults: { enabled: true },
    params: [],
    applies: facts => facts.probes?.structure?.tagLayout !== undefined,
    test: facts => {
      const layout = facts.probes!.structure!.tagLayout!
      // A block at the end that doesn't check out: not what the preference
      // says either way, and the fix leaves such a file alone
      if (layout.problem) return `The tags at the end of the file can't be told apart from the audio: ${layout.problem}`
      const reasons = formatChanges(layout.container, layout.blocks, facts.tagFormats ?? DEFAULT_TAG_FORMATS).reasons
      return reasons.length ? reasons.join('; ') : null
    },
  },
  {
    id: 'decode',
    stage: 'health',
    issueTitle: 'Decode errors',
    probe: 'decode',
    label: 'Decodes cleanly',
    description: 'Decodes the whole file. FLAC is tested with flac -t, which also checks the MD5 of the audio; other formats with ffmpeg.',
    severity: 'error',
    cost: DECODE_COST,
    defaults: { enabled: true },
    params: [],
    applies: facts => facts.probes?.decode !== undefined,
    test: facts => {
      const d = facts.probes!.decode!
      if (d.recheck) return 'Needs a new decode check: the stored result is from an older version that misread flac\'s warnings'
      if (d.error) return `Decode error: ${d.error}`
      if (d.md5 === 'mismatch') return 'The audio does not match the MD5 stored in the file'
      return null
    },
  },
  {
    id: 'length_mismatch',
    stage: 'health',
    issueTitle: 'Header length differs from the audio',
    probe: 'decode',
    label: 'Header length matches the audio',
    description: 'Compares the length the file header gives with the length of the audio that decodes. A shorter audio length usually means the file was cut short.',
    severity: 'error',
    cost: { tier: 'slow', text: SAME_DECODE },
    defaults: { enabled: true, toleranceSeconds: 1 },
    params: [{ key: 'toleranceSeconds', label: 'Tolerance (seconds)', min: 0 }],
    applies: facts => facts.probes?.decode?.headerSec != null && facts.probes.decode.decodedSec != null,
    test: (facts, settings) => {
      const { headerSec, decodedSec } = facts.probes!.decode!
      const diff = Math.abs(headerSec! - decodedSec!)
      return diff > Number(settings.toleranceSeconds ?? 1)
        ? `The header says ${fmtSec(headerSec!)}, the audio is ${fmtSec(decodedSec!)}`
        : null
    },
  },
  {
    id: 'silent',
    stage: 'health',
    issueTitle: 'Silent audio',
    probe: 'decode',
    label: 'Silent audio',
    description: 'Flags files whose loudest sample is below the threshold: silence, or near it.',
    severity: 'warning',
    cost: { tier: 'slow', text: SAME_DECODE },
    defaults: { enabled: true, maxPeakDb: -60 },
    params: [{ key: 'maxPeakDb', label: 'Silent below (dBFS)' }],
    applies: facts => facts.probes?.decode !== undefined && !facts.probes.decode.error && facts.probes.decode.decodedSec != null,
    test: (facts, settings) => {
      const peak = facts.probes!.decode!.peakDb
      const max = Number(settings.maxPeakDb ?? -60)
      if (peak === null || peak === undefined) return 'Digital silence'
      return peak < max ? `Peak level ${peak.toFixed(1)} dBFS` : null
    },
  },
  {
    id: 'fake_24bit',
    stage: 'health',
    issueTitle: 'Fake 24-bit',
    probe: 'decode',
    label: 'Fake 24-bit',
    description: 'Flags 24-bit files whose samples use only 16 bits: a 16-bit source padded with zeros.',
    severity: 'warning',
    cost: { tier: 'slow', text: SAME_DECODE },
    defaults: { enabled: true },
    params: [],
    applies: facts => (facts.probes?.decode?.storedBits ?? 0) > 16 && facts.probes!.decode!.usedBits != null && !facts.probes!.decode!.error,
    test: facts => {
      const d = facts.probes!.decode!
      return d.usedBits! <= 16 ? `Stored as ${d.storedBits}-bit, but the samples use ${d.usedBits} bits` : null
    },
  },
  {
    id: 'fake_lossless',
    stage: 'health',
    issueTitle: 'Possibly fake lossless',
    probe: 'spectrum',
    label: 'Fake lossless',
    description: 'Looks for a steep high-frequency cutoff in lossless files, the mark of a lossy source (MP3, AAC). A hit means possibly lossy-sourced: check its spectrogram. Lossy encoders that keep the full band (some AAC at 256 kbps) are not caught.',
    severity: 'warning',
    cost: { tier: 'slow', text: 'Slow: about 0.5–1.5 s per lossless track, runs as a background job. New inbox files are checked while they are processed.' },
    defaults: { enabled: false, minDropDb: 25 },
    params: [{ key: 'minDropDb', label: 'Cliff of at least (dB)', min: 10 }],
    applies: facts => facts.probes?.spectrum !== undefined && !facts.probes.spectrum.skipped,
    test: (facts, settings) => {
      const s = facts.probes!.spectrum!
      return s.cutoffHz !== null && s.dropDb >= Number(settings.minDropDb ?? 25)
        ? `Possibly lossy-sourced: steep cutoff at ${(s.cutoffHz / 1000).toFixed(1)} kHz (${Math.round(s.dropDb)} dB drop)`
        : null
    },
  },
  {
    id: 'acoustid_recording',
    stage: 'health',
    issueTitle: 'AcoustID disagrees with the recording ID',
    probe: 'acoustid',
    label: 'AcoustID agrees with the recording ID',
    description: 'Fingerprints tracks tagged with a MusicBrainz recording ID and looks the audio up on AcoustID. Flags tracks whose audio AcoustID links only to other recordings: a wrong tag, or the wrong audio. Run from Health.',
    severity: 'warning',
    cost: { tier: 'network', text: 'Uses AcoustID: about 3 requests/s, ~4.6 h per 50k tracks. Only runs when started from Health.' },
    defaults: { enabled: false },
    params: [],
    applies: facts => {
      const a = facts.probes?.acoustid
      return a !== undefined && a.recordingId === firstTag(facts, 'musicbrainz_recordingid')
    },
    test: facts => {
      const a = facts.probes!.acoustid!
      return a.result === 'other'
        ? `AcoustID links this audio to a different recording${a.others?.length ? ` (${a.others.slice(0, 3).join(', ')})` : ''}`
        : null
    },
  },
  {
    id: 'musicbrainz_length',
    stage: 'health',
    issueTitle: 'Length differs from MusicBrainz',
    probe: 'musicbrainz',
    label: 'Length matches MusicBrainz',
    description: 'Compares each track\'s length with the track length on its MusicBrainz release, within max(seconds, percent). Informational: releases differ, but a much shorter file may be cut short (the only way to catch a cut-short Ogg file). Run from Health.',
    severity: 'info',
    cost: { tier: 'network', text: 'Uses MusicBrainz: 1 request per album at 1 request/s (~3 h per 10k albums). Only runs when started from Health.' },
    defaults: { enabled: false, toleranceSeconds: 3, tolerancePercent: 2 },
    params: [
      { key: 'toleranceSeconds', label: 'Tolerance (seconds)', min: 0 },
      { key: 'tolerancePercent', label: 'or (percent)', min: 0 },
    ],
    applies: facts => {
      const m = facts.probes?.musicbrainz
      return m !== undefined && m.expectedSec !== null && m.releaseId === firstTag(facts, 'musicbrainz_releaseid')
        && durationSeconds(facts.duration) !== null
    },
    test: (facts, settings) => {
      const expected = facts.probes!.musicbrainz!.expectedSec!
      const actual = durationSeconds(facts.duration)!
      const tolerance = Math.max(Number(settings.toleranceSeconds ?? 3), expected * Number(settings.tolerancePercent ?? 2) / 100)
      return Math.abs(actual - expected) > tolerance
        ? `${fmtSec(actual)} here, ${fmtSec(expected)} on MusicBrainz`
        : null
    },
  },
]

/** The checks that are part of track health: all of them. */
export const HEALTH_INTEGRITY_CHECKS = INTEGRITY_CHECKS

/** The checks that judge a probe's result. */
export const checksOfProbe = (probe: ProbeId) => INTEGRITY_CHECKS.filter(c => c.probe === probe)

/** Whether a check is on in config.healthChecks (its default when not saved). */
export function integrityCheckOn(id: string, healthChecks: unknown): boolean {
  const check = INTEGRITY_CHECKS.find(c => c.id === id)
  if (!check) return false
  const saved = (healthChecks as { integrity?: Record<string, { enabled?: unknown }> } | undefined)?.integrity?.[id]?.enabled
  return typeof saved === 'boolean' ? saved : check.defaults.enabled
}

/** Whether any check that needs this probe is on. */
export const probeWanted = (probe: ProbeId, healthChecks: unknown): boolean =>
  checksOfProbe(probe).some(c => integrityCheckOn(c.id, healthChecks))

/**
 * A decode result from before flac's warnings were told apart from its
 * errors: its "error" is flac's warning about an ID3v2 tag. What it found
 * no longer counts, but it is not dropped either (the file would look
 * checked and clean): it is kept marked for a re-check, which the decode
 * check reports and the next decode run does.
 */
const staleDecode = (id: string, rec: ProbeRecord) =>
  id === 'decode' && /WARNING, ID3v2 tag found/.test(String((rec as DecodeRecord).error ?? ''))

/** The probe results that still describe the file (same size and mtime as the row). */
export function currentProbes(json: string | null | undefined, size: number | null | undefined, mtime: number | null | undefined): Probes {
  if (!json) return {}
  let all: Record<string, ProbeRecord>
  try { all = JSON.parse(json) } catch { return {} }
  if (!all || typeof all !== 'object') return {}
  const out: Record<string, ProbeRecord> = {}
  for (const [id, rec] of Object.entries(all)) {
    if (!rec || typeof rec !== 'object' || rec.size !== size || rec.mtime !== mtime) continue
    out[id] = staleDecode(id, rec) ? { size: rec.size, mtime: rec.mtime, at: rec.at, recheck: true } : rec
  }
  return out as Probes
}

/** The integrity_json of a track with one probe's result set (or removed). */
export function withProbe(json: string | null | undefined, probe: ProbeId, record: ProbeRecord | null): string {
  let all: Record<string, unknown> = {}
  try { all = JSON.parse(json || '{}') ?? {} } catch { /* a damaged value is replaced */ }
  if (record) all[probe] = record
  else delete all[probe]
  return JSON.stringify(all)
}
