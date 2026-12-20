// Graffiti writes its own fields where Picard does, but a tag stored under any
// other name (MUSICBRAINZ_RECORDINGID next to Picard's MUSICBRAINZ_TRACKID,
// TXXX:LYRICS next to USLT...) is read as a tag of its own, keyed
// "name:<name>". Writing the standard field never touches it; only an
// explicit write or removal of that key does. The files are checked with each
// format's own tool, not through Graffiti.
import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BINS, execFileP, hasBin, makeSilentFlac, makeSilentOgg, makeSilentM4a } from '../../__tests__/helpers.js'
import { CliTagDriver } from '../CliTagDriver.js'

const driver = new CliTagDriver({ metaflac: BINS.metaflac, vorbiscomment: BINS.vorbiscomment, AtomicParsley: BINS.AtomicParsley })

let tmpDir: string
before(async () => { tmpDir = await mkdtemp(join(tmpdir(), 'gt-other-names-')) })
after(async () => { await rm(tmpDir, { recursive: true, force: true }) })

let n = 0
const file = (ext: string) => join(tmpDir, `track-${n++}${ext}`)
const UTF8 = { ...process.env, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' }

const RECORDING = '8f3471b5-7e6a-48da-86a9-c1c07a0f47ae'
const NEW = '11111111-1111-1111-1111-111111111111'
const OLD = '00000000-0000-0000-0000-000000000000'

async function skipUnless(t: { skip: (m: string) => void }, ...bins: string[]): Promise<boolean> {
  for (const b of bins) if (!(await hasBin(b))) { t.skip(`${b} required`); return true }
  return false
}

// --- FLAC and OGG ---

interface VorbisFormat {
  name: string
  ext: string
  bins: string[]
  make: (p: string) => Promise<void>
  comments: (p: string) => Promise<string[]>
  add: (p: string, comments: string[]) => Promise<void>
}

const VORBIS: VorbisFormat[] = [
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

for (const fmt of VORBIS) {
  describe(`${fmt.name}: tags under other names are tags of their own`, () => {
    const newFile = async (t: { skip: (m: string) => void }) => {
      if (await skipUnless(t, ...fmt.bins)) return null
      const f = file(fmt.ext)
      await fmt.make(f)
      await fmt.add(f, [
        `MUSICBRAINZ_TRACKID=${RECORDING}`,
        `MUSICBRAINZ_RECORDINGID=${OLD}`,
        'REMIXER=New Remixer',
        'REMIXEDBY=Old Remixer',
        'INITIALKEY=Dm',
        'ENCODED_BY=Old Encoder',
        'RG_TRACK_GAIN=-1 dB',
        'TRACKTOTAL=12',
        'TOTALTRACKS=10',
      ])
      return f
    }

    test('both names are read, each under its own key', async t => {
      const f = await newFile(t)
      if (!f) return
      const tags = await driver.readTags(f)
      assert.equal(tags.musicbrainz_recordingid, RECORDING)
      assert.equal(tags['name:musicbrainz_recordingid'], OLD)
      assert.equal(tags.remixedby, 'New Remixer')
      assert.equal(tags['name:remixedby'], 'Old Remixer')
      assert.equal(tags['name:initialkey'], 'Dm')
      assert.equal(tags['name:encoded_by'], 'Old Encoder')
      assert.equal(tags['name:rg_track_gain'], '-1 dB')
      assert.equal(tags.tracktotal, '12')
      assert.equal(tags['name:totaltracks'], '10')
      // Not merged into the standard fields
      assert.equal(tags.key, undefined)
      assert.equal(tags.replaygain_track_gain, undefined)
      // Library scans read the same
      assert.deepEqual((await driver.readTagsBatch([f])).get(f), tags)
    })

    test('a file with only an old name has an empty standard field', async t => {
      if (await skipUnless(t, ...fmt.bins)) return
      const f = file(fmt.ext)
      await fmt.make(f)
      await fmt.add(f, [`MUSICBRAINZ_RECORDINGID=${OLD}`, 'TOTALTRACKS=10'])
      const tags = await driver.readTags(f)
      assert.equal(tags.musicbrainz_recordingid, undefined)
      assert.equal(tags['name:musicbrainz_recordingid'], OLD)
      assert.equal(tags.tracktotal, undefined)
      assert.equal(tags['name:totaltracks'], '10')
    })

    test('writing the standard field leaves the old name untouched', async t => {
      const f = await newFile(t)
      if (!f) return
      await driver.writeTags(f, { musicbrainz_recordingid: NEW, remixedby: 'Newer', tracktotal: '13', key: 'Am' })
      const c = await fmt.comments(f)
      for (const want of [
        `MUSICBRAINZ_TRACKID=${NEW}`, 'REMIXER=Newer', 'TRACKTOTAL=13', 'KEY=Am',
        `MUSICBRAINZ_RECORDINGID=${OLD}`, 'REMIXEDBY=Old Remixer', 'TOTALTRACKS=10', 'INITIALKEY=Dm',
      ]) assert.ok(c.includes(want), `${want} in ${JSON.stringify(c)}`)
    })

    test('writing back everything read changes nothing', async t => {
      const f = await newFile(t)
      if (!f) return
      // Vorbis comment names are case-insensitive
      const upper = (c: string[]) => c.map(x => x.slice(0, x.indexOf('=')).toUpperCase() + x.slice(x.indexOf('='))).sort()
      const before = upper(await fmt.comments(f))
      await driver.writeTags(f, await driver.readTags(f))
      assert.deepEqual(upper(await fmt.comments(f)), before)
    })

    test('the old name can be edited and removed on its own', async t => {
      const f = await newFile(t)
      if (!f) return
      await driver.writeTags(f, { 'name:remixedby': 'Edited' })
      let c = await fmt.comments(f)
      assert.ok(c.includes('REMIXEDBY=Edited'), JSON.stringify(c))
      assert.ok(c.includes('REMIXER=New Remixer'))

      await driver.removeTags(f, ['name:musicbrainz_recordingid'])
      c = await fmt.comments(f)
      assert.ok(!names(c).includes('MUSICBRAINZ_RECORDINGID'), JSON.stringify(c))
      assert.ok(c.includes(`MUSICBRAINZ_TRACKID=${RECORDING}`))

      // The editor clears a field by saving it empty
      await driver.writeTags(f, { 'name:initialkey': '' })
      c = await fmt.comments(f)
      assert.ok(!names(c).includes('INITIALKEY'), JSON.stringify(c))
      assert.equal((await driver.readTags(f))['name:initialkey'], undefined)
    })
  })
}

// --- MP3 ---

const syncsafe = (b: Buffer, at: number) => (b[at] << 21) | (b[at + 1] << 14) | (b[at + 2] << 7) | b[at + 3]

/** TXXX frames of an MP3, description -> value, read without node-id3 */
async function txxxFrames(path: string): Promise<Record<string, string>> {
  const buf = await readFile(path)
  const version = buf[3]
  const end = 10 + syncsafe(buf, 6)
  const out: Record<string, string> = {}
  for (let at = 10; at + 10 <= end && buf[at] !== 0;) {
    const id = buf.toString('latin1', at, at + 4)
    const size = version === 4 ? syncsafe(buf, at + 4) : buf.readUInt32BE(at + 4)
    const body = buf.subarray(at + 10, at + 10 + size)
    if (id === 'TXXX') {
      const enc = body[0]
      const text = enc === 3 || enc === 0 ? body.subarray(1).toString(enc === 3 ? 'utf8' : 'latin1')
        : body.subarray(3).toString('utf16le').replace(/\0﻿/, '\0')
      const [desc, ...value] = text.split('\0')
      out[desc] = value.join('\0').replace(/\0+$/, '')
    }
    at += 10 + size
  }
  return out
}

const v24 = (id: string, body: Buffer) => {
  const size = Buffer.from([(body.length >> 21) & 0x7f, (body.length >> 14) & 0x7f, (body.length >> 7) & 0x7f, body.length & 0x7f])
  return Buffer.concat([Buffer.from(id, 'latin1'), size, Buffer.from([0, 0]), body])
}
const utf8 = (...parts: string[]) => Buffer.concat([Buffer.from([3]), Buffer.from(parts.join('\0'), 'utf8')])

async function mp3WithFrames(frames: Buffer[]): Promise<string> {
  const f = file('.mp3')
  await execFileP(BINS.ffmpeg, [
    '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-ac', '1', '-ar', '44100',
    '-id3v2_version', '0', '-write_xing', '0', f,
  ])
  const body = Buffer.concat(frames)
  const header = Buffer.from([0x49, 0x44, 0x33, 4, 0, 0,
    (body.length >> 21) & 0x7f, (body.length >> 14) & 0x7f, (body.length >> 7) & 0x7f, body.length & 0x7f])
  await writeFile(f, Buffer.concat([header, body, await readFile(f)]))
  return f
}

describe('MP3: TXXX frames under other names are tags of their own', () => {
  const newFile = async (t: { skip: (m: string) => void }) => {
    if (await skipUnless(t, BINS.ffmpeg)) return null
    return mp3WithFrames([
      v24('TIT2', utf8('Song')),
      v24('USLT', Buffer.concat([Buffer.from([3]), Buffer.from('eng', 'latin1'), Buffer.from([0]), Buffer.from('new lyrics', 'utf8')])),
      v24('TXXX', utf8('LYRICS', 'old lyrics')),
      v24('TXXX', utf8('MusicBrainz Album Id', RECORDING)),
      v24('TXXX', utf8('MUSICBRAINZ_RELEASEID', OLD)),
      v24('TXXX', utf8('MUSICBRAINZ_RECORDINGID', OLD)),
    ])
  }

  test('both are read, each under its own key', async t => {
    const f = await newFile(t)
    if (!f) return
    const tags = await driver.readTags(f)
    assert.equal(tags.lyrics, 'new lyrics')
    assert.equal(tags['name:lyrics'], 'old lyrics')
    assert.equal(tags.musicbrainz_releaseid, RECORDING)
    assert.equal(tags['name:musicbrainz_releaseid'], OLD)
    assert.equal(tags.musicbrainz_recordingid, undefined)
    assert.equal(tags['name:musicbrainz_recordingid'], OLD)
  })

  test('writing the standard field leaves the old frame untouched', async t => {
    const f = await newFile(t)
    if (!f) return
    await driver.writeTags(f, { lyrics: 'newer', musicbrainz_releaseid: NEW })
    const frames = await txxxFrames(f)
    assert.equal(frames.LYRICS, 'old lyrics')
    assert.equal(frames.MUSICBRAINZ_RELEASEID, OLD)
    assert.equal(frames['MusicBrainz Album Id'], NEW)
    const tags = await driver.readTags(f)
    assert.equal(tags.lyrics, 'newer')
    assert.equal(tags['name:lyrics'], 'old lyrics')
  })

  test('the old frame can be edited and removed on its own', async t => {
    const f = await newFile(t)
    if (!f) return
    await driver.writeTags(f, { 'name:lyrics': 'edited' })
    assert.equal((await txxxFrames(f)).LYRICS, 'edited')
    await driver.removeTags(f, ['name:musicbrainz_releaseid'])
    let frames = await txxxFrames(f)
    assert.equal(frames.MUSICBRAINZ_RELEASEID, undefined)
    assert.equal(frames['MusicBrainz Album Id'], RECORDING)
    await driver.writeTags(f, { 'name:lyrics': '' })
    frames = await txxxFrames(f)
    assert.equal(frames.LYRICS, undefined)
    assert.equal((await driver.readTags(f)).lyrics, 'new lyrics')
  })
})

// --- M4A ---

async function apAtoms(path: string): Promise<string> {
  const { stdout } = await execFileP(BINS.AtomicParsley, [path, '-t'])
  return stdout
}

describe('M4A: freeform atoms under other names are tags of their own', () => {
  const newFile = async (t: { skip: (m: string) => void }) => {
    if (await skipUnless(t, BINS.AtomicParsley, BINS.ffmpeg)) return null
    const f = file('.m4a')
    await makeSilentM4a(f)
    await execFileP(BINS.AtomicParsley, [f,
      '--lyrics', 'new lyrics',
      '--rDNSatom', 'old lyrics', 'name=LYRICS', 'domain=com.apple.iTunes',
      '--rDNSatom', RECORDING, 'name=MusicBrainz Track Id', 'domain=com.apple.iTunes',
      '--rDNSatom', OLD, 'name=MUSICBRAINZ_RECORDINGID', 'domain=com.apple.iTunes',
      '--rDNSatom', 'smpb', 'name=iTunSMPB', 'domain=com.apple.iTunes',
      '--overWrite'])
    return f
  }

  test('both are read, each under its own key', async t => {
    const f = await newFile(t)
    if (!f) return
    const tags = await driver.readTags(f)
    assert.equal(tags.lyrics, 'new lyrics')
    assert.equal(tags['name:lyrics'], 'old lyrics')
    assert.equal(tags.musicbrainz_recordingid, RECORDING)
    assert.equal(tags['name:musicbrainz_recordingid'], OLD)
  })

  test('writing the standard field leaves the old atom untouched', async t => {
    const f = await newFile(t)
    if (!f) return
    await driver.writeTags(f, { lyrics: 'newer', musicbrainz_recordingid: NEW })
    const atoms = await apAtoms(f)
    assert.ok(atoms.includes('[com.apple.iTunes;LYRICS] contains: old lyrics'), atoms)
    assert.ok(atoms.includes(`[com.apple.iTunes;MUSICBRAINZ_RECORDINGID] contains: ${OLD}`), atoms)
    assert.ok(atoms.includes(`[com.apple.iTunes;MusicBrainz Track Id] contains: ${NEW}`), atoms)
  })

  test('writing back everything read adds no atoms', async t => {
    const f = await newFile(t)
    if (!f) return
    const count = (s: string) => s.split('\n').filter(l => l.startsWith('Atom ')).length
    const before = await apAtoms(f)
    await driver.writeTags(f, await driver.readTags(f))
    const after = await apAtoms(f)
    assert.equal(count(after), count(before), after)
    assert.ok(after.includes('[com.apple.iTunes;iTunSMPB] contains: smpb'), after)
  })

  test('the old atom can be edited and removed on its own', async t => {
    const f = await newFile(t)
    if (!f) return
    await driver.writeTags(f, { 'name:lyrics': 'edited' })
    let atoms = await apAtoms(f)
    assert.ok(atoms.includes('[com.apple.iTunes;LYRICS] contains: edited'), atoms)
    await driver.removeTags(f, ['name:musicbrainz_recordingid'])
    atoms = await apAtoms(f)
    assert.ok(!atoms.includes('MUSICBRAINZ_RECORDINGID'), atoms)
    assert.ok(atoms.includes(`[com.apple.iTunes;MusicBrainz Track Id] contains: ${RECORDING}`), atoms)
    await driver.writeTags(f, { 'name:lyrics': '' })
    atoms = await apAtoms(f)
    assert.ok(!atoms.includes(';LYRICS]'), atoms)
    assert.equal((await driver.readTags(f)).lyrics, 'new lyrics')
  })
})
