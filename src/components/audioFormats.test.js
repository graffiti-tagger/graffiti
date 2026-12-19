import { test } from 'node:test'
import assert from 'node:assert/strict'
import { AUDIO_EXTS, UPLOAD_ACCEPT, isAudioFile, splitUploads, uploadResult } from './audioFormats.js'

test('only the formats the backend can tag count as audio', () => {
  assert.deepEqual([...AUDIO_EXTS].sort(), ['.flac', '.m4a', '.mp3', '.ogg'])
  assert.equal(UPLOAD_ACCEPT, '.flac,.mp3,.ogg,.m4a,.zip')
  assert.ok(isAudioFile('Song.FLAC'))
  for (const name of ['a.wav', 'a.aiff', 'a.aac', 'noext']) assert.ok(!isAudioFile(name), name)
})

test('dropped files the inbox would refuse are named, not dropped silently', () => {
  const { accepted, rejected } = splitUploads([{ name: 'a.flac' }, { name: 'b.zip' }, { name: 'c.wav' }])
  assert.deepEqual(accepted.map(f => f.name), ['a.flac', 'b.zip'])
  assert.deepEqual(rejected, ['c.wav'])
})

test('an upload that added files but skipped some is done, with warnings', () => {
  assert.deepEqual(uploadResult({ files: ['/inbox/a.flac'], errors: [], warnings: ['b.wav: not supported'] }),
    { phase: 'done', files: ['/inbox/a.flac'], warnings: ['b.wav: not supported'] })
})

test('an upload that added nothing is an error', () => {
  assert.deepEqual(uploadResult({ files: [], errors: [], warnings: ['b.wav: not supported'] }),
    { phase: 'error', error: 'b.wav: not supported' })
  assert.deepEqual(uploadResult({ files: [], errors: ['x: disk full'], warnings: [] }),
    { phase: 'error', error: 'x: disk full' })
})
