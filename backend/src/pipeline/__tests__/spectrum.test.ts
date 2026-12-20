import { test } from 'node:test'
import assert from 'node:assert/strict'
import { analyseSpectrum, findCutoff, spectrogramPng, FFT_SIZE } from '../spectrum.js'
import { checkFakeLossless } from '../audio-info.js'
import { BINS } from '../../__tests__/helpers.js'
import { fixtures, fixturesProblem } from '../../__tests__/integrityFixtures.js'

const RATE = 44_100
/** An average spectrum (dB per bin) from a level function of frequency. */
const spectrum = (level: (hz: number) => number) =>
  Array.from({ length: FFT_SIZE / 2 }, (_, k) => level(k * RATE / FFT_SIZE))

test('findCutoff: a steep cliff is found, however loud the treble below it', () => {
  // Pink-ish: -3 dB per octave, then nothing above 16 kHz (MP3 at 128 kbps)
  const pink = (hz: number) => -10 * Math.log10(Math.max(hz, 20) / 1000)
  const lossy = findCutoff(spectrum(hz => hz < 16_000 ? pink(hz) : -110), RATE)
  assert.ok(lossy.cutoffHz! > 15_700 && lossy.cutoffHz! < 16_300, String(lossy.cutoffHz))
  assert.ok(lossy.dropDb > 50)
  // Quiet treble (the old check's false positive) still has a cliff when lossy...
  const quiet = findCutoff(spectrum(hz => hz < 19_500 ? pink(hz) - 45 : -120), RATE)
  assert.ok(quiet.cutoffHz! > 19_000)
})

test('findCutoff: gradual roll-offs, dips and the anti-alias filter near 22 kHz are not cutoffs', () => {
  // Dark recording: 24 dB per octave above 4 kHz, down to the noise floor
  const dark = findCutoff(spectrum(hz => Math.max(-100, hz < 4000 ? 0 : -24 * Math.log2(hz / 4000))), RATE)
  assert.equal(dark.cutoffHz, null)
  // A notch with treble above it
  assert.equal(findCutoff(spectrum(hz => hz > 15_000 && hz < 16_000 ? -90 : -20), RATE).cutoffHz, null)
  // Genuine 44.1 kHz audio: the anti-alias filter's cliff at 21.5 kHz is above the search range
  assert.equal(findCutoff(spectrum(hz => hz < 21_500 ? -20 : -110), RATE).cutoffHz, null)
  // A small step is no cliff
  assert.equal(findCutoff(spectrum(hz => hz < 17_000 ? -20 : -35), RATE).cutoffHz, null)
})

// The research's results: the old absolute-level check (highpass at 16 kHz,
// max below -40 dB) missed the 320 kbps MP3 and came within 0.4 dB of
// flagging genuine files with little treble.
test('fake lossless on real files: lossy sources at 128 and 320 kbps are caught; genuine files, dark or bright, are not', async t => {
  const why = await fixturesProblem(); if (why) return t.skip(why)
  const f = (await fixtures())!
  const fake128 = await analyseSpectrum(f.fake128, BINS.ffmpeg)
  assert.ok(fake128.cutoffHz! > 15_000 && fake128.cutoffHz! < 17_500, `128 kbps cutoff at ${fake128.cutoffHz}`)
  const fake320 = await analyseSpectrum(f.fake320, BINS.ffmpeg)
  assert.ok(fake320.cutoffHz! > 19_000 && fake320.cutoffHz! < 20_600, `320 kbps cutoff at ${fake320.cutoffHz}`)
  for (const genuine of [f.flac, f.flacDark, f.flac24]) {
    const r = await analyseSpectrum(genuine, BINS.ffmpeg)
    assert.equal(r.cutoffHz, null, `${genuine}: ${JSON.stringify(r)}`)
  }
  const hit = await checkFakeLossless(f.fake320, BINS.ffmpeg)
  assert.equal(hit.suspicious, true)
  assert.match(hit.message!, /^Possibly lossy-sourced: steep cutoff at (19|20)\.\d kHz \(\d+ dB drop\)$/)
  // Lossy files themselves and AAC in M4A are not lossless: not checked
  assert.deepEqual(await checkFakeLossless(f.mp3, BINS.ffmpeg), { suspicious: false })
  assert.deepEqual(await checkFakeLossless(f.m4a, BINS.ffmpeg, { codec: 'aac' }), { suspicious: false })
  assert.equal((await checkFakeLossless(f.alac, BINS.ffmpeg, { codec: 'alac' })).suspicious, false)
})

test('spectrogram: a PNG of the file', async t => {
  const why = await fixturesProblem(); if (why) return t.skip(why)
  const png = await spectrogramPng((await fixtures())!.fake128, BINS.ffmpeg)
  assert.deepEqual([...png.subarray(1, 4)], [...Buffer.from('PNG')])
})
