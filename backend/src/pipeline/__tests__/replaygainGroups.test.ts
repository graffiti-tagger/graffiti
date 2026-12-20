import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { albumGainExplanation, albumGainGroups, albumSplitReasons, libraryReplayGainGroups, runReplayGain } from '../replaygain.js'
import { BINS, execFileP, hasBin, makeSilentFlac } from '../../__tests__/helpers.js'
import { TagDrivers } from '../../drivers/index.js'

const driver = new TagDrivers({ metaflac: BINS.metaflac })

const withGain = JSON.stringify({ replaygain_track_gain: '-7.1 dB' })

test('library "missing" scan covers the whole album when any track lacks ReplayGain', () => {
  const groups = libraryReplayGainGroups([
    { path: '/music/A/01.flac', tags_json: withGain },
    { path: '/music/A/02.flac', tags_json: '{}' }, // newly added track
    { path: '/music/B/01.flac', tags_json: withGain },
  ], 'missing')
  assert.deepEqual(groups, [['/music/A/01.flac', '/music/A/02.flac']],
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
  assert.deepEqual(groups, [['01.flac', '02.flac', '03.flac'].map(n => join(album, n))])
})

test('library groups split a folder that holds several albums', () => {
  const tags = (album: string, extra: Record<string, string> = {}) => JSON.stringify({ albumartist: 'Artist', album, ...extra })
  const groups = libraryReplayGainGroups([
    { path: '/inbox/01.flac', tags_json: tags('One') },
    { path: '/inbox/02.flac', tags_json: tags('Two') },
    { path: '/inbox/03.flac', tags_json: tags('One') },
    { path: '/inbox/04.flac', tags_json: tags('Two', { replaygain_track_gain: '-7.1 dB' }) },
    { path: '/inbox/05.flac', tags_json: tags('Three', { replaygain_track_gain: '-7.1 dB' }) },
  ], 'missing')
  assert.deepEqual(groups, [
    ['/inbox/01.flac', '/inbox/03.flac'],
    ['/inbox/02.flac', '/inbox/04.flac'],
  ], 'album Three has ReplayGain on every track, so it is not rescanned')
})

test('two releases with the same name in one folder are two albums', () => {
  const tags = (releaseId?: string) => JSON.stringify({ albumartist: 'Artist', album: 'Live', ...(releaseId ? { musicbrainz_releaseid: releaseId } : {}) })
  const groups = libraryReplayGainGroups([
    { path: '/inbox/a1.flac', tags_json: tags('rel-a') },
    { path: '/inbox/b1.flac', tags_json: tags('rel-b') },
    { path: '/inbox/a2.flac', tags_json: tags('rel-a') },
    { path: '/inbox/x.flac', tags_json: tags() },
  ], 'all')
  assert.deepEqual(groups, [['/inbox/a1.flac', '/inbox/a2.flac'], ['/inbox/b1.flac'], ['/inbox/x.flac']])
})

test('a track without a release ID stays with the only release of its album', () => {
  const tags = (releaseId?: string) => JSON.stringify({ album: 'Live', ...(releaseId ? { musicbrainz_releaseid: releaseId } : {}) })
  const groups = libraryReplayGainGroups([
    { path: '/inbox/1.flac', tags_json: tags('rel-a') },
    { path: '/inbox/2.flac', tags_json: tags() }, // still under review
  ], 'all')
  assert.deepEqual(groups, [['/inbox/1.flac', '/inbox/2.flac']])
})

test('a compilation without an album artist is one album', () => {
  const groups = libraryReplayGainGroups([
    { path: '/inbox/1.flac', tags_json: JSON.stringify({ artist: 'A', album: 'Hits' }) },
    { path: '/inbox/2.flac', tags_json: JSON.stringify({ artist: 'B', album: 'Hits' }) },
  ], 'all')
  assert.deepEqual(groups, [['/inbox/1.flac', '/inbox/2.flac']])
})

test('batch groups: only the albums of the processed files, each with all its tracks in the folder', async t => {
  if (!(await hasBin(BINS.metaflac)) || !(await hasBin(BINS.ffmpeg))) return t.skip('needs metaflac and ffmpeg')
  const dir = await mkdtemp(join(tmpdir(), 'gt-rg-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = async (name: string, album: string) => {
    const p = join(dir, name)
    await makeSilentFlac(p)
    await driver.writeTags(p, { albumartist: 'Artist', album })
    return p
  }
  const a1 = await file('a1.flac', 'One')
  const a2 = await file('a2.flac', 'One')
  const b1 = await file('b1.flac', 'Two')
  const b2 = await file('b2.flac', 'Two')
  await file('c1.flac', 'Three')

  const groups = await albumGainGroups([a1, b2], p => driver.readTags(p))
  assert.deepEqual(groups, [[a1, a2], [b1, b2]], 'album Three is not in this job, so rsgain must not touch it')
})

test('one folder with two albums gets two album gains, each shared within its album', async t => {
  if (!(await hasBin(BINS.rsgain)) || !(await hasBin(BINS.metaflac)) || !(await hasBin(BINS.ffmpeg))) return t.skip('needs rsgain, metaflac and ffmpeg')
  const dir = await mkdtemp(join(tmpdir(), 'gt-rg-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  // A loud album and a quiet album, two tracks each, in one inbox folder
  const file = async (name: string, album: string, volume: number, freq: number) => {
    const p = join(dir, name)
    await execFileP(BINS.ffmpeg, ['-y', '-f', 'lavfi', '-i', `sine=frequency=${freq}:duration=2`, '-af', `volume=${volume}`, '-ac', '1', '-ar', '44100', p])
    await driver.writeTags(p, { albumartist: 'Artist', album })
    return p
  }
  const loud = [await file('01.flac', 'Loud', 1, 440), await file('03.flac', 'Loud', 0.5, 660)]
  const quiet = [await file('02.flac', 'Quiet', 0.05, 440), await file('04.flac', 'Quiet', 0.02, 660)]

  const groups = await albumGainGroups([...loud, ...quiet], p => driver.readTags(p))
  for (const group of groups) await runReplayGain(group, BINS.rsgain, 'r128')

  const albumGain = async (p: string) => String((await driver.readTags(p)).replaygain_album_gain)
  const [l1, l2, q1, q2] = await Promise.all([...loud, ...quiet].map(albumGain))
  assert.equal(l1, l2, 'both loud tracks share one album gain')
  assert.equal(q1, q2, 'both quiet tracks share one album gain')
  assert.notEqual(l1, q1, 'the two albums have different album gains')
  // Track gains differ within each album, so the album gain is really per album
  assert.notEqual(String((await driver.readTags(loud[0])).replaygain_track_gain), String((await driver.readTags(loud[1])).replaygain_track_gain))
})

test('albumSplitReasons: why one Health album gets several album gains from folder runs, naming the odd tracks', () => {
  const t = (albumartist: string, releaseId = '') => ({ artist: 'X', ...(albumartist ? { albumartist } : {}), album: 'A', ...(releaseId ? { musicbrainz_releaseid: releaseId } : {}) })
  const texts = (files: Array<{ path: string; tags: Record<string, unknown> }>) => albumSplitReasons(files).map(r => [r.kind, r.text])
  assert.deepEqual(texts([{ path: '/m/A/1.mp3', tags: t('X') }, { path: '/m/A/2.mp3', tags: t('X') }]), [])
  // 9 + 1: a kept "(1)" copy from another release
  const nine = Array.from({ length: 9 }, (_, i) => ({ path: `/m/A/0${i + 1}.mp3`, tags: t('X', 'r1') }))
  assert.deepEqual(texts([...nine, { path: '/m/A/05 (1).mp3', tags: t('X', 'r2') }]), [['release_id', '1 track has a different release ID (05 (1).mp3)']])
  // Tracks without a release ID join the only one there is
  assert.deepEqual(texts([{ path: '/m/A/1.mp3', tags: t('X', 'r1') }, { path: '/m/A/2.mp3', tags: t('X') }]), [])
  assert.deepEqual(texts([{ path: '/m/A/1.mp3', tags: t('X') }, { path: '/m/A/2.mp3', tags: t('X') }, { path: '/m/A (1)/3.mp3', tags: t('X') }]), [['folders', '1 track is in another folder (3.mp3)']])
  // Health falls back to the artist; folder runs use the album artist tag only
  assert.deepEqual(texts([{ path: '/m/A/1.mp3', tags: t('X') }, { path: '/m/A/2.mp3', tags: t('X') }, { path: '/m/A/3.mp3', tags: t('') }]), [['album_artist', '1 track has no album artist tag (3.mp3)']])
})

test('albumGainExplanation: what differs, why, and the fix', () => {
  const row = (path: string, album_gain: string | null, releaseId = 'r1') => ({ path, album_gain, tags_json: JSON.stringify({ albumartist: 'X', album: 'A', musicbrainz_releaseid: releaseId }) })
  assert.equal(albumGainExplanation([row('/m/A/1.mp3', '-1.00 dB'), row('/m/A/2.mp3', '-1.00 dB')]), null)
  assert.deepEqual(albumGainExplanation([row('/m/A/1.mp3', '-1.00 dB'), row('/m/A/2.mp3', null)]),
    { detail: '1 of 2 tracks has none.', fix: 'Run ReplayGain (rsgain) on the whole album.' })
  assert.deepEqual(albumGainExplanation([row('/m/A/1.mp3', '-1.00 dB'), row('/m/A/2.mp3', '-1.00 dB'), row('/m/A/3.mp3', '-2.00 dB', 'r2')]), {
    detail: '2 different album gains. 1 track has a different release ID (3.mp3), so ReplayGain on a folder or the whole library splits the album.',
    fix: 'Set the release ID (MusicBrainz in Fix, or Refetch) to match the rest of the album, then run ReplayGain on the album.',
  })
})
