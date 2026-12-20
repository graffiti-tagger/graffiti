// FLAC and OGG files (Vorbis comments) get each tag under the name MusicBrainz
// Picard uses (picard/formats/vorbis.py): MUSICBRAINZ_TRACKID for the
// recording ID, MUSICBRAINZ_ALBUMID for the release ID, REMIXER... The files
// are checked with metaflac and vorbiscomment directly, not through Graffiti.
import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BINS, execFileP, hasBin, makeSilentFlac, makeSilentOgg } from '../../__tests__/helpers.js'
import { CliTagDriver } from '../CliTagDriver.js'

const driver = new CliTagDriver({ metaflac: BINS.metaflac, vorbiscomment: BINS.vorbiscomment })

let tmpDir: string
before(async () => { tmpDir = await mkdtemp(join(tmpdir(), 'gt-vorbis-names-')) })
after(async () => { await rm(tmpDir, { recursive: true, force: true }) })

let n = 0
const UTF8 = { ...process.env, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' }

interface Format {
  name: string
  ext: string
  bins: string[]
  make: (p: string) => Promise<void>
  /** The file's comments as NAME=value lines, read by the format's own tool */
  comments: (p: string) => Promise<string[]>
  /** Adds comments with the format's own tool, keeping the others */
  add: (p: string, comments: string[]) => Promise<void>
}

const FORMATS: Format[] = [
  {
    name: 'FLAC', ext: '.flac', bins: [BINS.metaflac, BINS.ffmpeg], make: makeSilentFlac,
    comments: async p => {
      const { stdout } = await execFileP(BINS.metaflac, ['--list', '--block-type=VORBIS_COMMENT', p], { env: UTF8 })
      return [...stdout.matchAll(/^\s+comment\[\d+\]: (.*)$/gm)].map(m => m[1])
    },
    add: async (p, comments) => {
      await execFileP(BINS.metaflac, [...comments.map(c => `--set-tag=${c}`), p], { env: UTF8 })
    },
  },
  {
    name: 'OGG', ext: '.ogg', bins: [BINS.vorbiscomment, BINS.ffmpeg], make: makeSilentOgg,
    comments: async p => {
      const { stdout } = await execFileP(BINS.vorbiscomment, ['-l', '-R', p])
      return stdout.split('\n').filter(Boolean)
    },
    add: async (p, comments) => {
      await execFileP(BINS.vorbiscomment, ['-a', '-R', ...comments.flatMap(c => ['-t', c]), p])
    },
  },
]

const names = (comments: string[]) => comments.map(c => c.slice(0, c.indexOf('=')))
const has = (comments: string[], c: string) => comments.includes(c)

const RECORDING = '8f3471b5-7e6a-48da-86a9-c1c07a0f47ae'
const RELEASE = 'b84ee12a-09ef-421b-82de-0441a926375b'
const RELEASE_TRACK = 'd6b6fd30-7d72-3cd1-a3a1-0b8f7b4b1d39'
const OLD = '00000000-0000-0000-0000-000000000000'

for (const fmt of FORMATS) {
  describe(`${fmt.name}: Vorbis comment names follow Picard`, () => {
    const newFile = async (t: { skip: (m: string) => void }): Promise<string | null> => {
      for (const b of fmt.bins) if (!(await hasBin(b))) { t.skip(`${b} required`); return null }
      const f = join(tmpDir, `track-${n++}${fmt.ext}`)
      await fmt.make(f)
      return f
    }

    test('Graffiti writes Picard\'s names', async t => {
      const f = await newFile(t)
      if (!f) return
      await driver.writeTags(f, {
        title: 'Song',
        musicbrainz_recordingid: RECORDING,
        musicbrainz_releaseid: RELEASE,
        musicbrainz_releasetrackid: RELEASE_TRACK,
        musicbrainz_artistid: 'artist-id',
        musicbrainz_albumartistid: 'album-artist-id',
        musicbrainz_releasegroupid: 'group-id',
        acoustid_id: 'acoustid',
        remixedby: 'A Remixer',
        key: 'Am',
        rg_track_gain: '-7.23 dB',
        tracktotal: '12',
        disctotal: '2',
        releasecountry: 'GB',
      })
      const c = await fmt.comments(f)
      for (const want of [
        'TITLE=Song',
        `MUSICBRAINZ_TRACKID=${RECORDING}`,
        `MUSICBRAINZ_ALBUMID=${RELEASE}`,
        `MUSICBRAINZ_RELEASETRACKID=${RELEASE_TRACK}`,
        'MUSICBRAINZ_ARTISTID=artist-id',
        'MUSICBRAINZ_ALBUMARTISTID=album-artist-id',
        'MUSICBRAINZ_RELEASEGROUPID=group-id',
        'ACOUSTID_ID=acoustid',
        'REMIXER=A Remixer',
        'KEY=Am',
        'REPLAYGAIN_TRACK_GAIN=-7.23 dB',
        'TRACKTOTAL=12',
        'DISCTOTAL=2',
        'RELEASECOUNTRY=GB',
      ]) assert.ok(has(c, want), `${want} in ${JSON.stringify(c)}`)
      for (const old of ['MUSICBRAINZ_RECORDINGID', 'MUSICBRAINZ_RELEASEID', 'REMIXEDBY', 'RG_TRACK_GAIN', 'INITIALKEY']) {
        assert.ok(!names(c).includes(old), `no ${old}`)
      }
    })

    test('writes under Picard\'s names go to the same place', async t => {
      const f = await newFile(t)
      if (!f) return
      await driver.writeTags(f, { musicbrainz_trackid: RECORDING, MUSICBRAINZ_ALBUMID: RELEASE, remixer: 'R' })
      const c = await fmt.comments(f)
      assert.ok(has(c, `MUSICBRAINZ_TRACKID=${RECORDING}`))
      assert.ok(has(c, `MUSICBRAINZ_ALBUMID=${RELEASE}`))
      assert.ok(has(c, 'REMIXER=R'))
    })

    test('reads a file tagged with Picard\'s names', async t => {
      const f = await newFile(t)
      if (!f) return
      await fmt.add(f, [
        `MUSICBRAINZ_TRACKID=${RECORDING}`,
        `MUSICBRAINZ_ALBUMID=${RELEASE}`,
        `MUSICBRAINZ_RELEASETRACKID=${RELEASE_TRACK}`,
        'MUSICBRAINZ_ALBUMARTISTID=album-artist-id',
        'REMIXER=A Remixer',
        'KEY=Am',
        'REPLAYGAIN_TRACK_GAIN=-7.23 dB',
        'TRACKTOTAL=12',
        'DISCTOTAL=2',
        'CUSTOMTAG=kept',
      ])
      const tags = await driver.readTags(f)
      assert.equal(tags.musicbrainz_recordingid, RECORDING)
      assert.equal(tags.musicbrainz_releaseid, RELEASE)
      assert.equal(tags.musicbrainz_releasetrackid, RELEASE_TRACK)
      assert.equal(tags.musicbrainz_albumartistid, 'album-artist-id')
      assert.equal(tags.remixedby, 'A Remixer')
      assert.equal(tags.key, 'Am')
      assert.equal(tags.replaygain_track_gain, '-7.23 dB')
      assert.equal(tags.tracktotal, '12')
      assert.equal(tags.disctotal, '2')
      assert.equal(tags.customtag, 'kept')
      // Only the internal key, not Picard's name as well
      for (const k of ['musicbrainz_trackid', 'musicbrainz_albumid', 'remixer']) {
        assert.equal(tags[k], undefined, k)
      }
      // The batch reader (library scans) gives the same
      const batch = await driver.readTagsBatch([f])
      assert.deepEqual(batch.get(f), tags)
    })

    test('TOTALTRACKS is a tag of its own next to TRACKTOTAL', async t => {
      const f = await newFile(t)
      if (!f) return
      await fmt.add(f, ['TOTALTRACKS=10', 'TRACKTOTAL=12'])
      const tags = await driver.readTags(f)
      assert.equal(tags.tracktotal, '12')
      assert.equal(tags['name:totaltracks'], '10')
    })

    test('old names are read as tags of their own, and stay in the file', async t => {
      const f = await newFile(t)
      if (!f) return
      const old = [
        `MUSICBRAINZ_RECORDINGID=${OLD}`,
        `MUSICBRAINZ_RELEASEID=${OLD}`,
        'REMIXEDBY=Old Remixer',
        'INITIALKEY=Dm',
        'ENCODED_BY=Old Encoder',
        'RG_TRACK_GAIN=-1 dB',
      ]
      await fmt.add(f, old)
      const tags = await driver.readTags(f)
      for (const k of ['musicbrainz_recordingid', 'musicbrainz_releaseid', 'remixedby', 'key', 'replaygain_track_gain', 'rg_track_gain', 'initialkey', 'encoded_by']) {
        assert.equal(tags[k], undefined, `${k} not read as a known key`)
      }
      assert.equal(tags['name:musicbrainz_recordingid'], OLD)
      assert.equal(tags['name:remixedby'], 'Old Remixer')
      assert.equal(tags['name:initialkey'], 'Dm')
      // A write of other tags leaves them alone
      await driver.writeTags(f, { title: 'New title' })
      const c = await fmt.comments(f)
      assert.ok(has(c, 'TITLE=New title'))
      for (const o of old) assert.ok(has(c, o), `${o} kept`)
    })

    test('writing a key leaves tags under other names alone', async t => {
      const f = await newFile(t)
      if (!f) return
      await fmt.add(f, [`MUSICBRAINZ_RECORDINGID=${OLD}`, `MUSICBRAINZ_RELEASEID=${OLD}`, 'REMIXEDBY=Old', 'TOTALTRACKS=10'])
      await driver.writeTags(f, { musicbrainz_recordingid: RECORDING, remixedby: 'New', tracktotal: '12' })
      const c = await fmt.comments(f)
      assert.ok(has(c, `MUSICBRAINZ_TRACKID=${RECORDING}`))
      assert.ok(has(c, 'REMIXER=New'))
      assert.ok(has(c, 'TRACKTOTAL=12'))
      for (const kept of [`MUSICBRAINZ_RECORDINGID=${OLD}`, 'REMIXEDBY=Old', 'TOTALTRACKS=10', `MUSICBRAINZ_RELEASEID=${OLD}`]) {
        assert.ok(has(c, kept), `${kept} kept: ${JSON.stringify(c)}`)
      }
    })

    test('removeTags removes Picard\'s names and leaves old ones', async t => {
      const f = await newFile(t)
      if (!f) return
      await driver.writeTags(f, { title: 'Song', musicbrainz_recordingid: RECORDING, remixedby: 'R', rg_track_gain: '-1 dB' })
      await fmt.add(f, [`MUSICBRAINZ_RECORDINGID=${OLD}`])
      await driver.removeTags(f, ['musicbrainz_recordingid', 'remixedby', 'rg_track_gain'])
      const c = await fmt.comments(f)
      for (const gone of ['MUSICBRAINZ_TRACKID', 'REMIXER', 'REPLAYGAIN_TRACK_GAIN']) {
        assert.ok(!names(c).includes(gone), `${gone} removed`)
      }
      assert.ok(has(c, 'TITLE=Song'))
      assert.ok(has(c, `MUSICBRAINZ_RECORDINGID=${OLD}`), 'old name left in the file')
    })

    test('custom tags keep their name', async t => {
      const f = await newFile(t)
      if (!f) return
      await driver.writeTags(f, { my_tag: 'x' })
      assert.ok(has(await fmt.comments(f), 'MY_TAG=x'))
      assert.equal((await driver.readTags(f)).my_tag, 'x')
    })

    // Numbers and totals are separate comments, so each one is kept or
    // removed on its own
    test('track and disc totals are kept apart from their numbers', async t => {
      const NUMBERS = ['TRACKNUMBER', 'TRACKTOTAL', 'DISCNUMBER', 'DISCTOTAL']
      const fresh = async (tags: Record<string, string>) => {
        const f = await newFile(t)
        if (f && Object.keys(tags).length) await driver.writeTags(f, tags)
        return f
      }
      const numbers = async (f: string) => (await fmt.comments(f)).filter(c => NUMBERS.includes(c.slice(0, c.indexOf('=')))).sort()
      const full = { tracknumber: '3', tracktotal: '12', discnumber: '1', disctotal: '2' }

      // Writing only a total keeps the number already in the file
      let f = await fresh({ tracknumber: '3', discnumber: '1' })
      if (!f) return
      await driver.writeTags(f, { tracktotal: '12', disctotal: '2' })
      assert.deepEqual(await numbers(f), ['DISCNUMBER=1', 'DISCTOTAL=2', 'TRACKNUMBER=3', 'TRACKTOTAL=12'])

      // Writing only a total to a file with no number writes the total alone
      f = (await fresh({}))!
      await driver.writeTags(f, { tracktotal: '12', disctotal: '2' })
      assert.deepEqual(await numbers(f), ['DISCTOTAL=2', 'TRACKTOTAL=12'])

      // Removing the number keeps the total
      f = (await fresh(full))!
      await driver.removeTags(f, ['tracknumber', 'discnumber'])
      assert.deepEqual(await numbers(f), ['DISCTOTAL=2', 'TRACKTOTAL=12'])

      // Writing an empty number keeps the total
      f = (await fresh(full))!
      await driver.writeTags(f, { tracknumber: '', discnumber: '' })
      assert.ok((await numbers(f)).includes('TRACKTOTAL=12'))
      assert.ok((await numbers(f)).includes('DISCTOTAL=2'))

      // Removing the total keeps the number
      f = (await fresh(full))!
      await driver.removeTags(f, ['tracktotal', 'disctotal'])
      assert.deepEqual(await numbers(f), ['DISCNUMBER=1', 'TRACKNUMBER=3'])

      // Removing both removes both
      f = (await fresh(full))!
      await driver.removeTags(f, ['tracknumber', 'tracktotal', 'discnumber', 'disctotal'])
      assert.deepEqual(await numbers(f), [])
    })
  })
}
