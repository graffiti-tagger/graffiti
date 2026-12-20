// Runs the "decode" check of the integrity list (integrityChecks.ts).
import path from 'path'
import { runTool, timeoutForFiles, DECODE_BASE_MS, DECODE_MS_PER_MB, PROBE_TIMEOUT_MS } from '../runTool.js'

export interface IntegrityResult {
  ok: boolean
  message?: string
  /** The checker itself (ffmpeg/ffprobe) is missing; the file may be fine. */
  toolMissing?: boolean
}

// Decode all audio frames via ffmpeg - this validates FLAC CRCs and catches
// truncated or bit-corrupted files that ffprobe (header-only) would miss.
async function decodeAllFrames(filePath: string, ffmpegBin: string): Promise<IntegrityResult> {
  const devNull = process.platform === 'win32' ? 'NUL' : '/dev/null'
  try {
    const timeoutMs = await timeoutForFiles([filePath], DECODE_BASE_MS, DECODE_MS_PER_MB)
    const { stderr } = await runTool(ffmpegBin, [
      '-v', 'error',
      '-i', filePath,
      '-f', 'null',
      devNull,
    ], { timeoutMs, maxBuffer: 4 * 1024 * 1024, file: filePath })
    if (stderr.trim()) {
      return { ok: false, message: stderr.trim().split('\n')[0] }
    }
    return { ok: true }
  } catch (e: unknown) {
    const err = e as NodeJS.ErrnoException & { stderr?: string }
    if (err.code === 'ENOENT') return { ok: false, toolMissing: true, message: 'ffmpeg not found. Check Settings > Backend Tools' }
    const msg = (err.stderr?.trim() || err.message).split('\n')[0]
    return { ok: false, message: msg }
  }
}

export async function checkIntegrity(
  filePath: string,
  bins: { ffprobe: string; ffmpeg: string }
): Promise<IntegrityResult> {
  const ext = path.extname(filePath).slice(1).toLowerCase()

  // FLAC: decode all frames so CRC errors in audio data are caught
  if (ext === 'flac') {
    return decodeAllFrames(filePath, bins.ffmpeg)
  }

  // Everything else: ffprobe confirms the container is parseable
  try {
    const { stderr } = await runTool(bins.ffprobe, [
      '-v', 'error',
      '-show_entries', 'format=duration',
      '-of', 'default=noprint_wrappers=1',
      filePath,
    ], { timeoutMs: PROBE_TIMEOUT_MS, file: filePath })
    if (stderr.trim()) {
      return { ok: false, message: stderr.trim().split('\n')[0] }
    }
    return { ok: true }
  } catch (e: unknown) {
    const err = e as NodeJS.ErrnoException & { stderr?: string }
    if (err.code === 'ENOENT') return { ok: false, toolMissing: true, message: 'ffprobe not found. Check Settings > Backend Tools' }
    const msg = (err.stderr?.trim() || err.message).split('\n')[0]
    return { ok: false, message: msg }
  }
}
