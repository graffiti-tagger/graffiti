import path from 'path'
import { runTool, PROBE_TIMEOUT_MS } from '../runTool.js'
import { isCancelled } from '../cancel.js'
import { analyseSpectrum } from './spectrum.js'
import { errorDetails, log } from '../eventLog.js'

export interface AudioInfo {
  codec: string
  sampleRate: number
  bitDepth: number | null
  channels: number
  duration: number
  bitrate: number | null
}

export interface AudioFlag {
  id: string
  message: string
}

export interface AudioInfoResult {
  info: AudioInfo
  flags: AudioFlag[]
}

export async function getAudioInfo(
  filePath: string,
  ffprobeBin: string
): Promise<AudioInfoResult> {
  let stdout: string
  try {
    ;({ stdout } = await runTool(ffprobeBin, [
      '-v', 'quiet',
      '-print_format', 'json',
      '-show_streams',
      '-show_format',
      filePath,
    ], { timeoutMs: PROBE_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024, file: filePath }))
  } catch (err) {
    throw new Error(`Failed to probe audio file: ${(err as Error).message}`)
  }

  let data: {
    streams: Array<{
      codec_type: string
      codec_name: string
      sample_rate?: string
      bits_per_sample?: number
      bits_per_raw_sample?: number | string
      channels?: number
    }>
    format: {
      duration?: string
      bit_rate?: string
    }
  }
  try {
    data = JSON.parse(stdout)
  } catch {
    throw new Error('Failed to parse ffprobe output: invalid JSON')
  }

  const stream = data.streams?.find(s => s.codec_type === 'audio')
  if (!stream) throw new Error('No audio stream found')

  // ffprobe reports bits_per_sample=0 for FLAC; the real value is in bits_per_raw_sample
  const bitDepth = (() => {
    const raw = Number(stream.bits_per_raw_sample ?? 0)
    if (raw > 0) return raw
    const bps = Number(stream.bits_per_sample ?? 0)
    return bps > 0 ? bps : null
  })()

  const info: AudioInfo = {
    codec: stream.codec_name,
    sampleRate: parseInt(stream.sample_rate ?? '0', 10),
    bitDepth,
    channels: stream.channels ?? 0,
    duration: parseFloat(data.format.duration ?? '0'),
    bitrate: data.format.bit_rate ? parseInt(data.format.bit_rate, 10) : null,
  }

  const flags: AudioFlag[] = []
  const ext = path.extname(filePath).slice(1).toLowerCase()

  if (['mp3', 'ogg', 'aac'].includes(ext) && info.bitrate !== null && info.bitrate < 192_000) {
    flags.push({ id: 'low_bitrate', message: `Low bitrate: ${Math.round(info.bitrate / 1000)} kbps` })
  }
  if (ext === 'm4a' && info.bitrate !== null && info.bitrate < 256_000) {
    flags.push({ id: 'low_bitrate', message: `Low bitrate: ${Math.round(info.bitrate / 1000)} kbps` })
  }
  if (ext === 'flac') {
    if (info.bitDepth !== null && info.bitDepth < 16) {
      flags.push({ id: 'unusual_encoding', message: `Unusual bit depth: ${info.bitDepth}-bit` })
    }
    if (info.sampleRate > 0 && info.sampleRate < 44100) {
      flags.push({ id: 'unusual_encoding', message: `Unusual sample rate: ${info.sampleRate} Hz` })
    }
  }

  return { info, flags }
}

/** Lossless formats: the ones a lossy source can hide in. M4A only when its codec is ALAC. */
export function isLossless(filePath: string, codec?: string | null): boolean {
  const ext = path.extname(filePath).slice(1).toLowerCase()
  if (['flac', 'wav', 'aif', 'aiff', 'wv', 'ape'].includes(ext)) return true
  return ext === 'm4a' && codec === 'alac'
}

/**
 * Fake lossless: a steep cutoff in the spectrum of a lossless file
 * (spectrum.ts). A hit is "possibly lossy-sourced", never certain.
 */
export async function checkFakeLossless(
  filePath: string,
  ffmpegBin: string,
  opts: { codec?: string | null; minDropDb?: number } = {},
): Promise<{ suspicious: boolean; message?: string; cutoffHz?: number | null; dropDb?: number; /** Set when the check could not run. */ error?: string }> {
  if (!isLossless(filePath, opts.codec)) return { suspicious: false }
  try {
    const result = await analyseSpectrum(filePath, ffmpegBin, opts.minDropDb !== undefined ? { minDropDb: opts.minDropDb } : {})
    if (result.cutoffHz === null) return { suspicious: false, cutoffHz: null, dropDb: result.dropDb }
    return {
      suspicious: true,
      cutoffHz: result.cutoffHz,
      dropDb: result.dropDb,
      message: `Possibly lossy-sourced: steep cutoff at ${(result.cutoffHz / 1000).toFixed(1)} kHz (${Math.round(result.dropDb)} dB drop)`,
    }
  } catch (err) {
    if (isCancelled(err)) throw err
    // Don't block processing if the check itself fails, but say it didn't run
    const error = (err as Error).message
    log.warn('process', `Fake-lossless check failed: ${error}`, { path: filePath, details: errorDetails(err) })
    return { suspicious: false, error }
  }
}
