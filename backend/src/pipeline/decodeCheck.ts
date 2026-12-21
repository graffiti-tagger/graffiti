// The full decode of the integrity list (integrityChecks.ts): every format
// is decoded once with ffmpeg, and FLAC also with `flac -t`, which checks the
// MD5 of the audio. The same ffmpeg pass measures the audio (astats): its
// decoded length against the length in the header, its peak level (silent
// files), and how many bits the samples use (fake 24-bit).
import path from 'path'
import { spawnTool, timeoutForFiles, DECODE_BASE_MS, DECODE_MS_PER_MB } from '../runTool.js'
import { isCancelled } from '../cancel.js'
import { readTagLayout } from '../drivers/tagBlocks.js'

export interface DecodeFacts {
  /** The first decode error, when there was one. */
  error?: string
  /** FLAC: the MD5 of the decoded audio against STREAMINFO's. */
  md5?: 'ok' | 'mismatch' | 'unset'
  /** The length the header gives, in seconds; null when the header has none or it is an estimate. */
  headerSec?: number | null
  /** The length of the audio that decoded, in seconds. */
  decodedSec?: number | null
  /** Peak level in dBFS; null for digital silence. */
  peakDb?: number | null
  /** Bits per sample the file stores (lossless formats); null for lossy. */
  storedBits?: number | null
  /** Bits the samples actually use. */
  usedBits?: number | null
}

export interface DecodeBins { ffmpeg: string; flac?: string }

/** A missing tool, so the file was not checked (not that it is damaged). */
export class ToolMissingError extends Error {}

const clean = (line: string) => line.replace(/^\[[^\]]*@ 0x[0-9a-f]+\] /, '').replace(/^\[(error|fatal)\] /, '').trim()

/** The facts from `ffmpeg -loglevel repeat+level+info ... -af astats -f null -` output. */
export function parseDecodeOutput(stderr: string): DecodeFacts {
  const lines = stderr.split('\n')
  const facts: DecodeFacts = {}
  const errorLine = lines.find(l => /\[(error|fatal)\]/.test(l))
  if (errorLine) facts.error = clean(errorLine)
  const estimated = /Estimating duration from bitrate/.test(stderr)
  const dur = stderr.match(/Duration: (\d+):(\d+):(\d+(?:\.\d+)?)/)
  facts.headerSec = dur && !estimated ? Number(dur[1]) * 3600 + Number(dur[2]) * 60 + Number(dur[3]) : null
  // The input stream, listed before the output's: "Stream #0:0: Audio: flac, 44100 Hz, stereo, s32 (24 bit)"
  const input = lines.find(l => /Stream #0:\d+.*: Audio:/.test(l))
  const rate = input?.match(/(\d+) Hz/)
  const sampleRate = rate ? Number(rate[1]) : null
  const bits = input?.match(/\((\d+) bit\)/)
  const fmt = input?.match(/, (s16|s16p|s32|s32p|u8|u8p)(?:,| |$)/)
  facts.storedBits = bits ? Number(bits[1]) : fmt ? (fmt[1].startsWith('s16') ? 16 : fmt[1].startsWith('u8') ? 8 : 32) : null
  const samples = stderr.match(/Number of samples: (\d+)/)
  facts.decodedSec = samples && sampleRate ? Number(samples[1]) / sampleRate : null
  const peak = stderr.match(/Peak level dB: (-?inf|-?\d+(?:\.\d+)?)/)
  facts.peakDb = peak ? (/inf/.test(peak[1]) ? null : Number(peak[1])) : null
  const used = stderr.match(/Bit depth: (\d+)\/(\d+)/)
  facts.usedBits = used ? Number(used[1]) : null
  return facts
}

/** Decodes the file in full and returns what was found. Throws ToolMissingError, or CancelledError on cancel. */
export async function decodeFacts(filePath: string, bins: DecodeBins): Promise<DecodeFacts> {
  const timeoutMs = await timeoutForFiles([filePath], DECODE_BASE_MS, DECODE_MS_PER_MB)
  let facts: DecodeFacts
  const range = await audioRange(filePath)
  try {
    const { stderr } = await spawnTool(bins.ffmpeg, [
      // -nostdin unless the audio comes in on stdin
      ...(range ? [] : ['-nostdin']), '-hide_banner', '-nostats', '-loglevel', 'repeat+level+info',
      '-i', range ? 'pipe:0' : filePath, '-map', '0:a:0', '-af', 'astats=measure_perchannel=none', '-f', 'null', '-',
    ], { timeoutMs, file: filePath, allowFailure: true, ...(range ? { stdinRange: { file: filePath, ...range } } : {}) })
    facts = parseDecodeOutput(stderr)
    if (!facts.error && facts.decodedSec == null) facts.error = 'ffmpeg decoded no audio'
  } catch (err) {
    if (isCancelled(err)) throw err
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw new ToolMissingError('ffmpeg not found. Check Settings > Backend Tools')
    facts = { error: (err as Error).message.split('\n')[0] }
  }
  if (path.extname(filePath).toLowerCase() === '.flac' && bins.flac) {
    const flac = await flacTest(filePath, bins.flac, timeoutMs, range)
    if (flac.md5) facts.md5 = flac.md5
    if (flac.error && !facts.error) facts.error = flac.error
  }
  return facts
}

/**
 * The bytes of a FLAC or Ogg file without tag blocks at its end (ID3v1,
 * APEv2), or null when it has none. Decoders read such a block as audio that
 * has lost sync (flac: LOST_SYNC; ffmpeg 6: "invalid sync code"), so they
 * would report a damaged file; those bytes are not sent to them. An ID3v2
 * tag in front both skip by themselves (flac with a warning). MP3 decoders
 * know ID3v1 and APEv2, so MP3s are read whole.
 */
async function audioRange(filePath: string): Promise<{ start: number; end: number } | null> {
  try {
    // Only for a file that is what its extension says: ffmpeg and flac are
    // asked about the file as named
    const ext = path.extname(filePath).toLowerCase()
    const named = ext === '.flac' ? 'flac' : ['.ogg', '.oga', '.opus'].includes(ext) ? 'ogg' : null
    const layout = named ? await readTagLayout(filePath) : null
    if (!layout || layout.container !== named || layout.problem) return null
    const tail = layout.blocks.filter(b => b.at === 'end')
    return tail.length ? { start: 0, end: Math.min(...tail.map(b => b.start)) } : null
  } catch {
    return null
  }
}

/** flac's lines that report an error: its warnings ("WARNING, ID3v2 tag found...") are not. */
export function flacErrorLine(stderr: string, filePath: string): string | null {
  // flac starts its lines with the file's path or base name ("-" for stdin)
  const prefixes = [`${filePath}: `, `${path.basename(filePath)}: `, '-: ']
  const strip = (l: string) => prefixes.reduce((s, p) => s.startsWith(p) ? s.slice(p.length) : s, l.trim())
  const line = stderr.split('\n').map(strip).find(l => l && !/^WARNING\b/.test(l))
  return line ? line.replace(/^\*\*\* /, '') : null
}

/** `flac -t`: decodes every frame and compares the MD5. A missing flac binary is skipped. */
async function flacTest(filePath: string, bin: string, timeoutMs: number, range: { start: number; end: number } | null = null): Promise<{ md5?: DecodeFacts['md5']; error?: string }> {
  try {
    const { stderr, code } = await spawnTool(bin, ['-t', '-s', range ? '-' : filePath], {
      timeoutMs, file: filePath, allowFailure: true, ...(range ? { stdinRange: { file: filePath, ...range } } : {}),
    })
    if (/MD5 signature mismatch/.test(stderr)) return { md5: 'mismatch' }
    if (/MD5 signature since it was unset/.test(stderr)) return { md5: 'unset' }
    if (code !== 0) return { error: flacErrorLine(stderr, filePath) ?? `flac exited with code ${code}` }
    return { md5: 'ok' }
  } catch (err) {
    if (isCancelled(err)) throw err
    // flac not installed: ffmpeg's decode still checks every frame's CRC
    return {}
  }
}

/** Decode problems that mean the file is damaged (not just odd). */
export function decodeProblem(facts: DecodeFacts): string | null {
  if (facts.error) return facts.error
  if (facts.md5 === 'mismatch') return 'The decoded audio does not match the MD5 stored in the file'
  return null
}
