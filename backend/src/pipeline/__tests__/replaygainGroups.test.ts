import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { albumGainGroups, libraryReplayGainGroups } from '../replaygain.js'

const withGain = JSON.stringify({ replaygain_track_gain: '-7.1 dB' })

test('library "missing" scan covers the whole album when any track lacks ReplayGain', () => {
  const groups = libraryReplayGainGroups([
    { path: '/music/A/01.flac', tags_json: withGain },
    { path: '/music/A/02.flac', tags_json: '{}' }, // newly added track
    { path: '/music/B/01.flac', tags_json: withGain },
  ], 'missing')
  assert.deepEqual([...groups.entries()], [['/music/A', ['/music/A/01.flac', '/music/A/02.flac']]],
    'album gain from the new track alone would disagree with the rest of the album')
})

test('batch album gain covers every audio file in the folder, not just the processed ones', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'gt-rg-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const album = join(dir, 'Album')
  await mkdir(album)
  for (const name of ['01.flac', '02.flac', '03.flac', 'cover.jpg', '.hidden.flac']) await writeFile(join(album, name), 'x')

  // Only 01 finished processing this time (02 needs review, 03 arrived later).
  const groups = await albumGainGroups([join(album, '01.flac')])
  assert.deepEqual([...groups.entries()], [[album, ['01.flac', '02.flac', '03.flac'].map(n => join(album, n))]])
})
