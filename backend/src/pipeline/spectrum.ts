// Fake lossless detection: the average spectrum of a file, and whether it
// ends in a steep cutoff. Lossy encoders (MP3, AAC, Vorbis) drop everything
// above a lowpass frequency, so a lossless file made from one has a cliff
// there: tens of dB lost within a few hundred Hz. Genuine recordings roll off
// gradually, however little treble they have, so the check looks at the
// steepness of the drop, not at how loud the treble is.
import { spawnTool } from '../runTool.js'
import { DECODE_BASE_MS, DECODE_MS_PER_MB, timeoutForFiles } from '../runTool.js'

export const FFT_SIZE = 4096

/** In-place radix-2 FFT of re/im (length a power of two). */
function fft(re: Float64Array, im: Float64Array): void {
  const n = re.length
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1
    for (; j & bit; bit >>= 1) j ^= bit
    j ^= bit
    if (i < j) {
      ;[re[i], re[j]] = [re[j], re[i]]
      ;[im[i], im[j]] = [im[j], im[i]]
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = -2 * Math.PI / len
    const wr = Math.cos(ang), wi = Math.sin(ang)
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0
      for (let k = 0; k < len / 2; k++) {
        const a = i + k, b = a + len / 2
        const tr = re[b] * cr - im[b] * ci
        const ti = re[b] * ci + im[b] * cr
        re[b] = re[a] - tr; im[b] = im[a] - ti
        re[a] += tr; im[a] += ti
        const ncr = cr * wr - ci * wi
        ci = cr * wi + ci * wr
        cr = ncr
      }
    }
  }
}

/** Accumulates the average power spectrum of mono float samples, frame by frame. */
export class SpectrumAverager {
  private readonly window: Float64Array
  private readonly re = new Float64Array(FFT_SIZE)
  private readonly im = new Float64Array(FFT_SIZE)
  private readonly frame = new Float64Array(FFT_SIZE)
  private filled = 0
  private frameIndex = 0
  readonly power = new Float64Array(FFT_SIZE / 2)
  frames = 0

  /** every: analyse one frame in this many (the rest are skipped to save time). */
  constructor(private readonly every = 2) {
    this.window = new Float64Array(FFT_SIZE)
    for (let i = 0; i < FFT_SIZE; i++) this.window[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (FFT_SIZE - 1))
  }

  push(samples: Float32Array): void {
    for (let i = 0; i < samples.length; i++) {
      this.frame[this.filled++] = samples[i]
      if (this.filled === FFT_SIZE) {
        if (this.frameIndex++ % this.every === 0) this.analyse()
        this.filled = 0
      }
    }
  }

  private analyse(): void {
    for (let i = 0; i < FFT_SIZE; i++) { this.re[i] = this.frame[i] * this.window[i]; this.im[i] = 0 }
    fft(this.re, this.im)
    for (let k = 0; k < FFT_SIZE / 2; k++) this.power[k] += this.re[k] * this.re[k] + this.im[k] * this.im[k]
    this.frames++
  }

  /** The average level of each bin in dB (relative, not dBFS). */
  levelsDb(): number[] {
    const out: number[] = []
    for (let k = 0; k < FFT_SIZE / 2; k++) out.push(10 * Math.log10(this.power[k] / Math.max(1, this.frames) + 1e-20))
    return out
  }
}

export interface CutoffResult {
  /** Frequency of the cliff in Hz, or null when there is none. */
  cutoffHz: number | null
  /** How far the level falls across the cliff, in dB. */
  dropDb: number
}

/** Settings of the cutoff search. */
export interface CutoffOptions {
  /** The fall across `widthHz` that counts as a cliff. */
  minDropDb?: number
  /** The width of the cliff: the drop is measured from just below to just above it. */
  widthHz?: number
  /** Cutoffs are searched for between these frequencies. */
  fromHz?: number
  toHz?: number
}

export const CUTOFF_DEFAULTS = { minDropDb: 25, widthHz: 500, fromHz: 11_000, toHz: 20_600 } as const

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length)

/**
 * Looks for a cliff in an average spectrum (levelsDb of SpectrumAverager):
 * the frequency where the level `widthHz` above is lowest compared to the
 * level `widthHz` below, and it stays down from there to the top of the
 * spectrum. A cliff needs to fall at least minDropDb.
 *
 * The search stops at 20.6 kHz: at 44.1 kHz the anti-alias filter of every
 * genuine recording makes a cliff just under 22 kHz, and lossy encoders cut
 * at 20.5 kHz or lower (LAME at 320 kbps: about 20 kHz).
 */
export function findCutoff(levels: number[], sampleRate: number, opts: CutoffOptions = {}): CutoffResult {
  const { minDropDb, widthHz, fromHz, toHz } = { ...CUTOFF_DEFAULTS, ...opts }
  const binHz = sampleRate / (2 * levels.length)
  const bin = (hz: number) => Math.max(0, Math.min(levels.length - 1, Math.round(hz / binHz)))
  const top = bin(Math.min(toHz, sampleRate / 2 - widthHz * 2))
  const w = Math.max(1, Math.round(widthHz / binHz))
  const gap = Math.max(1, Math.round(w / 4))
  const nyquistBin = bin(sampleRate / 2 - 300)
  let best: CutoffResult = { cutoffHz: null, dropDb: 0 }
  for (let k = bin(fromHz); k <= top; k++) {
    const below = mean(levels.slice(k - w, k - gap))
    const above = mean(levels.slice(k + gap, k + w))
    const drop = below - above
    if (drop <= best.dropDb) continue
    // Above the cliff the spectrum must stay down: a dip with treble above it is not a cutoff
    const rest = levels.slice(k + gap, nyquistBin)
    const restMax = rest.length ? Math.max(...smooth(rest, w)) : above
    if (below - restMax < minDropDb * 0.6) continue
    best = { cutoffHz: Math.round(k * binHz), dropDb: Math.round(drop * 10) / 10 }
  }
  return best.dropDb >= minDropDb ? best : { cutoffHz: null, dropDb: best.dropDb }
}

/** A moving average over `w` values, so one loud bin is not taken for treble. */
function smooth(xs: number[], w: number): number[] {
  if (xs.length <= w) return [mean(xs)]
  const out: number[] = []
  let sum = xs.slice(0, w).reduce((a, b) => a + b, 0)
  out.push(sum / w)
  for (let i = w; i < xs.length; i++) { sum += xs[i] - xs[i - w]; out.push(sum / w) }
  return out
}

export interface SpectrumResult extends CutoffResult {
  sampleRate: number
}

/** Decodes a file to mono and looks for a lossy cutoff in its spectrum. */
export async function analyseSpectrum(filePath: string, ffmpegBin: string, opts: CutoffOptions = {}): Promise<SpectrumResult> {
  const sampleRate = await probeSampleRate(filePath, ffmpegBin)
  const averager = new SpectrumAverager(4)
  let carry = Buffer.alloc(0)
  const timeoutMs = await timeoutForFiles([filePath], DECODE_BASE_MS, DECODE_MS_PER_MB)
  await spawnTool(ffmpegBin, ['-nostdin', '-v', 'error', '-i', filePath, '-map', '0:a:0', '-ac', '1', '-f', 'f32le', '-'], {
    timeoutMs, file: filePath,
    onStdout: chunk => {
      const buf = carry.length ? Buffer.concat([carry, chunk]) : chunk
      const usable = buf.length - (buf.length % 4)
      const floats = new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + usable))
      averager.push(floats)
      carry = Buffer.from(buf.subarray(usable))
    },
  })
  return { ...findCutoff(averager.levelsDb(), sampleRate, opts), sampleRate }
}

async function probeSampleRate(filePath: string, ffmpegBin: string): Promise<number> {
  // ffmpeg prints the input's format on stderr even when there is no output
  const { stderr } = await spawnTool(ffmpegBin, ['-nostdin', '-hide_banner', '-i', filePath], { timeoutMs: 60_000, file: filePath, allowFailure: true })
  const m = stderr.match(/Audio:[^\n]*?(\d+) Hz/)
  return m ? Number(m[1]) : 44_100
}

/**
 * A spectrogram of the file as a PNG (ffmpeg showspectrumpic): time across,
 * frequency up. A lossy source shows as a flat ceiling where the treble stops.
 */
export async function spectrogramPng(filePath: string, ffmpegBin: string): Promise<Buffer> {
  const chunks: Buffer[] = []
  const timeoutMs = await timeoutForFiles([filePath], DECODE_BASE_MS, DECODE_MS_PER_MB)
  await spawnTool(ffmpegBin, [
    '-nostdin', '-v', 'error', '-i', filePath,
    '-filter_complex', '[0:a:0]showspectrumpic=s=1024x512:mode=combined:legend=1:scale=log',
    '-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'png', '-',
  ], { timeoutMs, file: filePath, onStdout: chunk => { chunks.push(chunk) } })
  return Buffer.concat(chunks)
}
