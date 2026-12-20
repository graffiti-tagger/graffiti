// Real damaged files for the integrity tests, made with ffmpeg the way the
// integrity research made them: a broadband source (pink noise), encoded to
// each format, then bit-flipped, cut short or transcoded from lossy.
// Shared by test files; not a test file itself.
import { copyFile, readFile, writeFile, mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BINS, execFileP, hasBin } from './helpers.js'

const ff = (...args: string[]) => execFileP(BINS.ffmpeg, ['-nostdin', '-v', 'error', '-y', ...args])

/** XORs a few bytes in the middle of a file: a bit flip in the audio data. */
export async function flipBytes(src: string, dest: string, at = 0.5): Promise<void> {
  const buf = Buffer.from(await readFile(src))
  const pos = Math.floor(buf.length * at)
  for (let i = 0; i < 8; i++) buf[pos + i * 97] ^= 0xff
  await writeFile(dest, buf)
}

/** Keeps the first `share` of a file: a download or copy cut short. */
export async function truncate(src: string, dest: string, share = 0.6): Promise<void> {
  const buf = await readFile(src)
  await writeFile(dest, buf.subarray(0, Math.floor(buf.length * share)))
}

/** Sets the MD5 in a FLAC file's STREAMINFO (no ID3 in front): zeros, or a wrong value. */
export async function setFlacMd5(src: string, dest: string, md5: 'zero' | 'wrong'): Promise<void> {
  const buf = Buffer.from(await readFile(src))
  for (let i = 26; i < 42; i++) buf[i] = md5 === 'zero' ? 0 : buf[i] ^ 0x5a
  await writeFile(dest, buf)
}

export interface Fixtures {
  dir: string
  wav: string
  flac: string; flacFlip: string; flacTrunc: string; flacNoMd5: string; flacBadMd5: string
  flac24: string; flacPad24: string; flacSilent: string; flacDark: string
  mp3: string; mp3Flip: string; mp3Trunc: string; mp3NoTag: string
  ogg: string; oggFlip: string
  m4a: string; m4aTrunc: string; m4aFast: string; m4aFastTrunc: string; alac: string; alacTrunc: string
  /** Lossless files made from lossy sources. */
  fake128: string; fake320: string
}

let made: Promise<Fixtures | null> | undefined

/** Why the fixtures can't be made here, or null. */
export async function fixturesProblem(): Promise<string | null> {
  if (!(await hasBin(BINS.ffmpeg))) return 'ffmpeg not found'
  return (await fixtures()) ? null : 'ffmpeg could not make the fixtures (needs libmp3lame and libvorbis)'
}

/** The fixtures, made once per test process (about 20 s of audio each). */
export function fixtures(): Promise<Fixtures | null> {
  made ??= (async () => {
    try {
      const dir = await mkdtemp(join(tmpdir(), 'gt-integrity-fixtures-'))
      const p = (name: string) => join(dir, name)
      const f = {} as Fixtures
      f.dir = dir
      f.wav = p('src.wav')
      await ff('-f', 'lavfi', '-i', 'anoisesrc=color=pink:amplitude=0.5:duration=20:seed=7', '-ac', '2', '-ar', '44100', '-c:a', 'pcm_s16le', f.wav)
      f.flac = p('good.flac'); await ff('-i', f.wav, '-c:a', 'flac', f.flac)
      f.flacFlip = p('flip.flac'); await flipBytes(f.flac, f.flacFlip)
      f.flacTrunc = p('trunc.flac'); await truncate(f.flac, f.flacTrunc)
      f.flacNoMd5 = p('nomd5.flac'); await setFlacMd5(f.flac, f.flacNoMd5, 'zero')
      f.flacBadMd5 = p('badmd5.flac'); await setFlacMd5(f.flac, f.flacBadMd5, 'wrong')
      // 16-bit audio stored as 24-bit, and true 24-bit
      f.flacPad24 = p('pad24.flac'); await ff('-i', f.wav, '-c:a', 'flac', '-sample_fmt', 's32', '-bits_per_raw_sample', '24', f.flacPad24)
      f.flac24 = p('true24.flac')
      await ff('-f', 'lavfi', '-i', 'anoisesrc=color=pink:amplitude=0.5:duration=20:seed=7', '-ac', '2', '-ar', '44100', '-c:a', 'flac', '-sample_fmt', 's32', '-bits_per_raw_sample', '24', f.flac24)
      f.flacSilent = p('silent.flac'); await ff('-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo', '-t', '10', '-c:a', 'flac', f.flacSilent)
      // Genuine, but with little treble: a gentle roll-off, no cliff
      f.flacDark = p('dark.flac'); await ff('-i', f.wav, '-af', 'lowpass=f=4000,lowpass=f=4000', '-c:a', 'flac', f.flacDark)
      f.mp3 = p('good.mp3'); await ff('-i', f.wav, '-c:a', 'libmp3lame', '-b:a', '128k', f.mp3)
      f.mp3Flip = p('flip.mp3'); await flipBytes(f.mp3, f.mp3Flip)
      f.mp3Trunc = p('trunc.mp3'); await truncate(f.mp3, f.mp3Trunc)
      f.mp3NoTag = p('notag.mp3'); await ff('-i', f.wav, '-c:a', 'libmp3lame', '-b:a', '128k', '-write_xing', '0', f.mp3NoTag)
      f.ogg = p('good.ogg'); await ff('-i', f.wav, '-c:a', 'libvorbis', '-q:a', '5', f.ogg)
      f.oggFlip = p('flip.ogg'); await flipBytes(f.ogg, f.oggFlip)
      f.m4a = p('good.m4a'); await ff('-i', f.wav, '-c:a', 'aac', '-b:a', '128k', f.m4a)
      f.m4aTrunc = p('trunc.m4a'); await truncate(f.m4a, f.m4aTrunc)
      f.m4aFast = p('fast.m4a'); await ff('-i', f.wav, '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', f.m4aFast)
      f.m4aFastTrunc = p('fast_trunc.m4a'); await truncate(f.m4aFast, f.m4aFastTrunc)
      f.alac = p('alac.m4a'); await ff('-i', f.wav, '-c:a', 'alac', f.alac)
      f.alacTrunc = p('alac_trunc.m4a'); await truncate(f.alac, f.alacTrunc)
      // Lossy to lossless: what fake lossless detection is for
      const mp3_320 = p('320.mp3'); await ff('-i', f.wav, '-c:a', 'libmp3lame', '-b:a', '320k', mp3_320)
      f.fake128 = p('fake128.flac'); await ff('-i', f.mp3, '-c:a', 'flac', f.fake128)
      f.fake320 = p('fake320.flac'); await ff('-i', mp3_320, '-c:a', 'flac', f.fake320)
      return f
    } catch {
      return null
    }
  })()
  return made
}

/** A copy of a fixture under another folder (a library or inbox). */
export async function copyTo(src: string, dir: string, name: string): Promise<string> {
  const dest = join(dir, name)
  await copyFile(src, dest)
  return dest
}
