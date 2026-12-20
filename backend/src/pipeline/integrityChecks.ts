// The integrity checks, in one list. Each runs at one of two stages:
// - process: run on the file while it is processed or fixed (integrity.ts
//   decodes it; audio-info.ts looks for fake lossless). Their switches are
//   the settings they always had.
// - health: judged from what a scan stored, as part of track health
//   (pipeline/health.ts). Their switches and parameters are in
//   config.healthChecks.integrity.
// More checks go here, with an id, a stage and their settings.
import type { CheckDefinition, CheckSettings, TrackFacts } from './health.js'

interface ProcessCheck {
  id: string
  stage: 'process'
  label: string
  description: string
  /** The config key that turns it on; none: always on. */
  configKey?: 'fakeLosslessDetection'
}

export interface HealthIntegrityCheck extends CheckDefinition {
  stage: 'health'
  /** Whether the facts it needs are known for this track. */
  applies: (facts: TrackFacts) => boolean
  /** Why this track fails, or null when it passes. Only called when it applies. */
  test: (facts: TrackFacts, settings: CheckSettings) => string | null
}

export type IntegrityCheckDefinition = ProcessCheck | HealthIntegrityCheck

/** Seconds in a duration as the drivers write it ("m:ss", "h:mm:ss" or plain seconds), or null. */
export function durationSeconds(duration: string | null | undefined): number | null {
  if (duration == null || duration.trim() === '') return null
  const parts = duration.trim().split(':')
  if (parts.some(p => !/^\d+(\.\d+)?$/.test(p))) return null
  return parts.reduce((total, p) => total * 60 + Number(p), 0)
}

export const TRACK_LENGTH = 'track_length'

export const INTEGRITY_CHECKS: IntegrityCheckDefinition[] = [
  {
    id: 'decode',
    stage: 'process',
    label: 'Decodes cleanly',
    description: 'FLAC files are decoded in full, which checks every frame. Other formats: ffprobe must read the file without errors.',
  },
  {
    id: 'fake_lossless',
    stage: 'process',
    label: 'Fake lossless',
    description: 'Flags lossless files whose spectrum looks like a lossy source (a sharp high-frequency cutoff).',
    configKey: 'fakeLosslessDetection',
  },
  {
    id: TRACK_LENGTH,
    stage: 'health',
    label: 'Track length',
    description: 'Flags tracks whose length is unknown, zero or below the minimum. These are often damaged or cut short.',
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
]

/** The checks that are part of track health. */
export const HEALTH_INTEGRITY_CHECKS = INTEGRITY_CHECKS.filter((c): c is HealthIntegrityCheck => c.stage === 'health')

/** Whether a process-stage check is on, from the setting it has always had. */
export function processCheckOn(id: string, config: Partial<Record<'fakeLosslessDetection', boolean>>): boolean {
  const check = INTEGRITY_CHECKS.find(c => c.id === id)
  if (!check || check.stage !== 'process') return false
  return check.configKey ? config[check.configKey] === true : true
}
