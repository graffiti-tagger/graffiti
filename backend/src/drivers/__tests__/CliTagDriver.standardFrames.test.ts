// Graffiti stores each tag where MusicBrainz Picard and the main players look
// for it (USLT for MP3 lyrics, ©lyr for M4A lyrics, Picard's TXXX and freeform
// names for MusicBrainz IDs...). These tests check the files with readers that
// don't go through Graffiti: a small ID3 frame parser below, ffprobe and
// AtomicParsley -t.
import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BINS, execFileP, hasBin, makeSilentMp3, makeSilentM4a } from '../../__tests__/helpers.js'
import { CliTagDriver } from '../CliTagDriver.js'

const driver = new CliTagDriver({ AtomicParsley: BINS.AtomicParsley })

const LYRICS = 'First line\nSecond line – ünïcode\n\nLast line'

let tmpDir: string
before(async () => { tmpDir = await mkdtemp(join(tmpdir(), 'gt-standard-frames-')) })
after(async () => { await rm(tmpDir, { recursive: true, force: true }) })

let n = 0
const file = (ext: string) => join(tmpDir, `track-${n++}${ext}`)

async function have(...bins: string[]): Promise<boolean> {
  for (const b of bins) if (!(await hasBin(b))) return false
  return true
}

// --- A minimal ID3v2.3/2.4 reader and writer, independent of node-id3 ---

interface Id3Frame { id: string; body: Buffer }

const syncsafe = (b: Buffer, at: number) =>
  (b[at] << 21) | (b[at + 1] << 14) | (b[at + 2] << 7) | b[at + 3]

async function id3Frames(path: string): Promise<Id3Frame[]> {
  const buf = await readFile(path)
  assert.equal(buf.toString('latin1', 0, 3), 'ID3', 'file has an ID3v2 tag')
  const version = buf[3]
  const end = 10 + syncsafe(buf, 6)
  const frames: Id3Frame[] = []
  let at = 10
  while (at + 10 <= end && buf[at] !== 0) {
    const id = buf.toString('latin1', at, at + 4)
    const size = version === 4 ? syncsafe(buf, at + 4) : buf.readUInt32BE(at + 4)
    frames.push({ id, body: buf.subarray(at + 10, at + 10 + size) })
    at += 10 + size
  }
  return frames
}

/** Text of an encoded string; ID3 text encodings 0-3. Keeps NUL separators. */
function decodeText(enc: number, b: Buffer): string {
  let s: string
  if (enc === 0) s = b.toString('latin1')
  else if (enc === 3) s = b.toString('utf8')
  else if (enc === 2) s = Buffer.from(b).swap16().toString('utf16le')
  else {
    // UTF-16 with a BOM; each NUL-separated part may carry its own BOM
    const parts: string[] = []
    for (let i = 0; i + 1 < b.length;) {
      let j = i
      while (j + 1 < b.length && !(b[j] === 0 && b[j + 1] === 0)) j += 2
      const part = b.subarray(i, j)
      const be = part[0] === 0xfe && part[1] === 0xff
      const body = part[0] === 0xff || be ? part.subarray(2) : part
      parts.push(be ? Buffer.from(body).swap16().toString('utf16le') : body.toString('utf16le'))
      i = j + 2
    }
    return parts.join('\0')
  }
  return s
}

const trimNul = (s: string) => s.replace(/\0+$/, '')
const textOf = (f: Id3Frame) => trimNul(decodeText(f.body[0], f.body.subarray(1)))

function txxx(frames: Id3Frame[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (const f of frames.filter(f => f.id === 'TXXX')) {
    const [desc, ...value] = decodeText(f.body[0], f.body.subarray(1)).split('\0')
    out[desc] = trimNul(value.join('\0'))
  }
  return out
}

function uslt(f: Id3Frame): { lang: string; desc: string; text: string } {
  const lang = f.body.toString('latin1', 1, 4)
  const [desc, ...text] = decodeText(f.body[0], f.body.subarray(4)).split('\0')
  return { lang, desc, text: trimNul(text.join('\0')) }
}

function ufid(f: Id3Frame): { owner: string; id: string } {
  const nul = f.body.indexOf(0)
  return { owner: f.body.toString('latin1', 0, nul), id: f.body.toString('latin1', nul + 1) }
}

const people = (f: Id3Frame) => textOf(f).split('\0')

// ID3v2.4 frames as Picard writes them (UTF-8), for "written by another tool" tests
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

async function ffprobeTags(path: string): Promise<Record<string, string>> {
  const { stdout } = await execFileP(BINS.ffprobe, ['-v', 'error', '-show_entries', 'format_tags', '-of', 'json', path])
  return JSON.parse(stdout).format.tags ?? {}
}

async function apAtoms(path: string): Promise<string> {
  const { stdout } = await execFileP(BINS.AtomicParsley, [path, '-t'])
  return stdout
}

// --- MP3 ---

describe('MP3 — standard ID3 frames', () => {
  test('lyrics go to USLT (language XXX, empty description), not TXXX', async t => {
    if (!(await have(BINS.ffmpeg, BINS.ffprobe))) { t.skip('ffmpeg and ffprobe required'); return }
    const f = file('.mp3')
    await makeSilentMp3(f)
    await driver.writeTags(f, { title: 'Song', lyrics: LYRICS })

    const frames = await id3Frames(f)
    const lyrics = frames.filter(fr => fr.id === 'USLT')
    assert.equal(lyrics.length, 1)
    assert.deepEqual(uslt(lyrics[0]), { lang: 'XXX', desc: '', text: LYRICS })
    assert.deepEqual(txxx(frames), {})
    assert.equal((await ffprobeTags(f))['lyrics-XXX'], LYRICS)
    assert.equal((await driver.readTags(f)).lyrics, LYRICS)
  })

  test('new lyrics replace the USLT frame; an empty value removes it', async t => {
    if (!(await have(BINS.ffmpeg))) { t.skip('ffmpeg required'); return }
    const f = file('.mp3')
    await makeSilentMp3(f)
    await driver.writeTags(f, { lyrics: 'old' })
    await driver.writeTags(f, { lyrics: 'new' })
    let frames = (await id3Frames(f)).filter(fr => fr.id === 'USLT')
    assert.deepEqual(frames.map(fr => uslt(fr).text), ['new'])
    await driver.writeTags(f, { lyrics: '' })
    frames = (await id3Frames(f)).filter(fr => fr.id === 'USLT')
    assert.equal(frames.length, 0)
    assert.equal((await driver.readTags(f)).lyrics, undefined)
  })

  test('MusicBrainz, AcoustID and release tags use Picard\'s frames', async t => {
    if (!(await have(BINS.ffmpeg))) { t.skip('ffmpeg required'); return }
    const f = file('.mp3')
    await makeSilentMp3(f)
    const tags = {
      musicbrainz_recordingid: 'rec-id',
      musicbrainz_releaseid: 'rel-id',
      musicbrainz_artistid: 'art-id',
      musicbrainz_albumartistid: 'aart-id',
      musicbrainz_releasegroupid: 'rg-id',
      musicbrainz_releasetrackid: 'trk-id',
      acoustid_id: 'aid',
      acoustid_fingerprint: 'AQAA',
      releasecountry: 'GB',
      releasestatus: 'official',
      releasetype: 'album',
      catalognumber: 'CAT 1',
      barcode: '123',
      replaygain_track_gain: '-7.00 dB',
    }
    await driver.writeTags(f, tags)

    const frames = await id3Frames(f)
    assert.deepEqual(txxx(frames), {
      'MusicBrainz Album Id': 'rel-id',
      'MusicBrainz Artist Id': 'art-id',
      'MusicBrainz Album Artist Id': 'aart-id',
      'MusicBrainz Release Group Id': 'rg-id',
      'MusicBrainz Release Track Id': 'trk-id',
      'Acoustid Id': 'aid',
      'Acoustid Fingerprint': 'AQAA',
      'MusicBrainz Album Release Country': 'GB',
      'MusicBrainz Album Status': 'official',
      'MusicBrainz Album Type': 'album',
      CATALOGNUMBER: 'CAT 1',
      BARCODE: '123',
      REPLAYGAIN_TRACK_GAIN: '-7.00 dB',
    })
    const ufids = frames.filter(fr => fr.id === 'UFID').map(ufid)
    assert.deepEqual(ufids, [{ owner: 'http://musicbrainz.org', id: 'rec-id' }])

    const read = await driver.readTags(f)
    for (const [k, v] of Object.entries(tags)) assert.equal(read[k], v, k)
  })

  test('logical keys and Picard\'s names go to the same frames', async t => {
    if (!(await have(BINS.ffmpeg))) { t.skip('ffmpeg required'); return }
    const f = file('.mp3')
    await makeSilentMp3(f)
    await driver.writeTags(f, {
      rg_album_gain: '-6.00 dB', musicbrainz_albumid: 'rel-id', musicbrainz_trackid: 'rec-id', initialkey: 'Am',
    })
    const frames = await id3Frames(f)
    assert.deepEqual(txxx(frames), { REPLAYGAIN_ALBUM_GAIN: '-6.00 dB', 'MusicBrainz Album Id': 'rel-id' })
    // Picard's MUSICBRAINZ_TRACKID is the recording ID
    assert.deepEqual(frames.filter(fr => fr.id === 'UFID').map(ufid), [{ owner: 'http://musicbrainz.org', id: 'rec-id' }])
    assert.equal(textOf(frames.find(fr => fr.id === 'TKEY')!), 'Am')
    const read = await driver.readTags(f)
    assert.equal(read.replaygain_album_gain, '-6.00 dB')
    assert.equal(read.musicbrainz_releaseid, 'rel-id')
    assert.equal(read.musicbrainz_recordingid, 'rec-id')
    assert.equal(read.key, 'Am')
  })

  test('totals, media, copyright, compilation and encoder use their own frames', async t => {
    if (!(await have(BINS.ffmpeg, BINS.ffprobe))) { t.skip('ffmpeg and ffprobe required'); return }
    const f = file('.mp3')
    await makeSilentMp3(f)
    const tags = {
      tracknumber: '3', tracktotal: '12', discnumber: '1', disctotal: '2',
      media: 'CD', copyright: '1976 Chiswick', compilation: '1', encoder: 'LAME 3.100',
    }
    await driver.writeTags(f, tags)

    const frames = await id3Frames(f)
    const text = (id: string) => textOf(frames.find(fr => fr.id === id)!)
    assert.equal(text('TRCK'), '3/12')
    assert.equal(text('TPOS'), '1/2')
    assert.equal(text('TMED'), 'CD')
    assert.equal(text('TCOP'), '1976 Chiswick')
    assert.equal(text('TCMP'), '1')
    assert.equal(text('TSSE'), 'LAME 3.100')
    assert.deepEqual(txxx(frames), {})
    const probe = await ffprobeTags(f)
    assert.equal(probe.compilation, '1')
    assert.equal(probe.copyright, '1976 Chiswick')

    const read = await driver.readTags(f)
    for (const [k, v] of Object.entries(tags)) assert.equal(read[k], v, k)

    // Changing the number alone keeps the total
    await driver.writeTags(f, { tracknumber: '4' })
    assert.equal(textOf((await id3Frames(f)).find(fr => fr.id === 'TRCK')!), '4/12')
    const after = await driver.readTags(f)
    assert.equal(after.tracknumber, '4')
    assert.equal(after.tracktotal, '12')
  })

  // TRCK and TPOS hold "n/total". ID3 has no form for a total with no number,
  // so that is written as 0/N, as M4A stores it, and 0 reads as no number.
  test('track and disc totals are kept apart from their numbers', async t => {
    if (!(await have(BINS.ffmpeg, BINS.ffprobe))) { t.skip('ffmpeg and ffprobe required'); return }
    const fresh = async (tags: Record<string, string>) => {
      const f = file('.mp3')
      await makeSilentMp3(f)
      if (Object.keys(tags).length) await driver.writeTags(f, tags)
      return f
    }
    // TRCK and TPOS as the frame parser reads them, checked against ffprobe
    const frames = async (f: string) => {
      const all = await id3Frames(f)
      const text = (id: string) => { const fr = all.find(x => x.id === id); return fr ? textOf(fr) : undefined }
      const probe = await ffprobeTags(f)
      assert.equal(probe.track, text('TRCK'), 'ffprobe track')
      assert.equal(probe.disc, text('TPOS'), 'ffprobe disc')
      return { TRCK: text('TRCK'), TPOS: text('TPOS') }
    }
    const numbers = async (f: string) => {
      const tags = await driver.readTags(f)
      return { tracknumber: tags.tracknumber, tracktotal: tags.tracktotal, discnumber: tags.discnumber, disctotal: tags.disctotal }
    }
    const full = { tracknumber: '3', tracktotal: '12', discnumber: '1', disctotal: '2' }
    const totalsOnly = { tracknumber: undefined, tracktotal: '12', discnumber: undefined, disctotal: '2' }

    // Writing only a total keeps the number already in the file
    let f = await fresh({ tracknumber: '3', discnumber: '1' })
    await driver.writeTags(f, { tracktotal: '12', disctotal: '2' })
    assert.deepEqual(await frames(f), { TRCK: '3/12', TPOS: '1/2' })

    // Writing only a total to a file with no number writes 0/N
    f = await fresh({})
    await driver.writeTags(f, { tracktotal: '12', disctotal: '2' })
    assert.deepEqual(await frames(f), { TRCK: '0/12', TPOS: '0/2' })
    assert.deepEqual(await numbers(f), totalsOnly)

    // Removing the number keeps the total
    f = await fresh(full)
    await driver.removeTags(f, ['tracknumber', 'discnumber'])
    assert.deepEqual(await frames(f), { TRCK: '0/12', TPOS: '0/2' })
    assert.deepEqual(await numbers(f), totalsOnly)

    // Writing an empty number is a removal too
    f = await fresh(full)
    await driver.writeTags(f, { tracknumber: '', discnumber: '' })
    assert.deepEqual(await frames(f), { TRCK: '0/12', TPOS: '0/2' })

    // Removing the total keeps the number
    f = await fresh(full)
    await driver.removeTags(f, ['tracktotal', 'disctotal'])
    assert.deepEqual(await frames(f), { TRCK: '3', TPOS: '1' })
    assert.deepEqual(await numbers(f), { tracknumber: '3', tracktotal: undefined, discnumber: '1', disctotal: undefined })

    // Removing both removes the frame
    f = await fresh(full)
    await driver.removeTags(f, ['tracknumber', 'tracktotal', 'discnumber', 'disctotal'])
    assert.deepEqual(await frames(f), { TRCK: undefined, TPOS: undefined })
    f = await fresh(full)
    await driver.writeTags(f, { tracknumber: '', tracktotal: '', discnumber: '', disctotal: '' })
    assert.deepEqual(await frames(f), { TRCK: undefined, TPOS: undefined })

    // Removing the total from a 0/N frame leaves no frame
    f = await fresh({ tracktotal: '12', disctotal: '2' })
    await driver.removeTags(f, ['tracktotal', 'disctotal'])
    assert.deepEqual(await frames(f), { TRCK: undefined, TPOS: undefined })

    // A new number replaces the 0
    f = await fresh({ tracktotal: '12' })
    await driver.writeTags(f, { tracknumber: '5' })
    assert.deepEqual((await frames(f)).TRCK, '5/12')
  })

  test('producer, engineer and mixer go to TIPL; performer to TMCL', async t => {
    if (!(await have(BINS.ffmpeg))) { t.skip('ffmpeg required'); return }
    const f = file('.mp3')
    await makeSilentMp3(f)
    await driver.writeTags(f, { producer: 'Vic Maile', engineer: 'Ann', mixer: 'Bob', performer: 'Joe Strummer' })

    let frames = await id3Frames(f)
    assert.deepEqual(people(frames.find(fr => fr.id === 'TIPL')!), ['producer', 'Vic Maile', 'engineer', 'Ann', 'mix', 'Bob'])
    assert.deepEqual(people(frames.find(fr => fr.id === 'TMCL')!), ['performer', 'Joe Strummer'])
    assert.deepEqual(txxx(frames), {})

    // Changing one role keeps the others
    await driver.writeTags(f, { engineer: 'Cy' })
    frames = await id3Frames(f)
    assert.deepEqual(people(frames.find(fr => fr.id === 'TIPL')!), ['producer', 'Vic Maile', 'mix', 'Bob', 'engineer', 'Cy'])
    const read = await driver.readTags(f)
    assert.equal(read.producer, 'Vic Maile')
    assert.equal(read.engineer, 'Cy')
    assert.equal(read.mixer, 'Bob')
    assert.equal(read.performer, 'Joe Strummer')
  })

  test('reads tags another tagger wrote into the standard ID3v2.4 frames', async t => {
    if (!(await have(BINS.ffmpeg))) { t.skip('ffmpeg required'); return }
    const f = await mp3WithFrames([
      v24('TIT2', utf8('Keys To Your Heart')),
      v24('TRCK', utf8('2/10')),
      v24('USLT', Buffer.concat([Buffer.from([3]), Buffer.from('eng', 'latin1'), Buffer.from([0]), Buffer.from(LYRICS, 'utf8')])),
      v24('UFID', Buffer.concat([Buffer.from('http://musicbrainz.org\0', 'latin1'), Buffer.from('rec-id', 'latin1')])),
      v24('TXXX', utf8('MusicBrainz Album Id', 'rel-id')),
      v24('TXXX', utf8('MusicBrainz Release Track Id', 'trk-id')),
      v24('TXXX', utf8('Acoustid Id', 'aid')),
      v24('TXXX', utf8('replaygain_track_gain', '-7.00 dB')),
      v24('TXXX', utf8('Some Custom Tag', 'custom')),
      v24('TCMP', utf8('1')),
      v24('TMED', utf8('Vinyl')),
      v24('TIPL', utf8('producer', 'Vic Maile', 'engineer', 'Ann')),
      v24('TMCL', utf8('guitar', 'Joe Strummer')),
    ])
    const tags = await driver.readTags(f)
    assert.equal(tags.title, 'Keys To Your Heart')
    assert.equal(tags.tracknumber, '2')
    assert.equal(tags.tracktotal, '10')
    assert.equal(tags.lyrics, LYRICS)
    assert.equal(tags.musicbrainz_recordingid, 'rec-id')
    assert.equal(tags.musicbrainz_releaseid, 'rel-id')
    assert.equal(tags.musicbrainz_releasetrackid, 'trk-id')
    assert.equal(tags.acoustid_id, 'aid')
    assert.equal(tags.replaygain_track_gain, '-7.00 dB')
    assert.equal(tags['some custom tag'], 'custom')
    assert.equal(tags.compilation, '1')
    assert.equal(tags.media, 'Vinyl')
    assert.equal(tags.producer, 'Vic Maile')
    assert.equal(tags.engineer, 'Ann')
    // Picard shows a TMCL role as "performer:guitar"; its Vorbis form is "Name (guitar)"
    assert.equal(tags.performer, 'Joe Strummer (guitar)')
  })

  test('old TXXX:LYRICS and TXXX:MUSICBRAINZ_* frames are tags of their own, and stay in the file', async t => {
    if (!(await have(BINS.ffmpeg))) { t.skip('ffmpeg required'); return }
    const f = await mp3WithFrames([
      v24('TIT2', utf8('Song')),
      v24('TXXX', utf8('LYRICS', 'old lyrics')),
      v24('TXXX', utf8('MUSICBRAINZ_RELEASEID', 'old-rel')),
      v24('TXXX', utf8('TRACKTOTAL', '9')),
    ])
    const tags = await driver.readTags(f)
    assert.equal(tags.lyrics, undefined)
    assert.equal(tags.musicbrainz_releaseid, undefined)
    assert.equal(tags.tracktotal, undefined)
    assert.equal(tags['name:lyrics'], 'old lyrics')
    assert.equal(tags['name:musicbrainz_releaseid'], 'old-rel')
    assert.equal(tags['name:tracktotal'], '9')

    await driver.writeTags(f, { ...tags, artist: 'Artist' })
    const kept = txxx(await id3Frames(f))
    assert.equal(kept.LYRICS, 'old lyrics')
    assert.equal(kept.MUSICBRAINZ_RELEASEID, 'old-rel')
    assert.equal(kept.TRACKTOTAL, '9')
    assert.equal((await driver.readTags(f)).artist, 'Artist')
  })

  test('removeTags removes the standard frames and leaves old TXXX frames', async t => {
    if (!(await have(BINS.ffmpeg))) { t.skip('ffmpeg required'); return }
    const f = await mp3WithFrames([v24('TIT2', utf8('Song')), v24('TXXX', utf8('LYRICS', 'old lyrics'))])
    await driver.writeTags(f, {
      lyrics: LYRICS, musicbrainz_recordingid: 'rec-id', musicbrainz_releaseid: 'rel-id',
      tracknumber: '3', tracktotal: '12', producer: 'Vic Maile', engineer: 'Ann',
    })
    await driver.removeTags(f, ['lyrics', 'musicbrainz_recordingid', 'musicbrainz_releaseid', 'tracktotal', 'producer'])

    const frames = await id3Frames(f)
    assert.equal(frames.filter(fr => fr.id === 'USLT').length, 0)
    assert.equal(frames.filter(fr => fr.id === 'UFID').length, 0)
    assert.deepEqual(txxx(frames), { LYRICS: 'old lyrics' })
    assert.equal(textOf(frames.find(fr => fr.id === 'TRCK')!), '3')
    assert.deepEqual(people(frames.find(fr => fr.id === 'TIPL')!), ['engineer', 'Ann'])
    const tags = await driver.readTags(f)
    assert.equal(tags.title, 'Song')
    assert.equal(tags.lyrics, undefined)
    assert.equal(tags.tracknumber, '3')
    assert.equal(tags.engineer, 'Ann')
  })
})

// --- M4A ---

describe('M4A — standard MP4 atoms', () => {
  test('lyrics, grouping, bpm and encoder go to ©lyr, ©grp, tmpo and ©too', async t => {
    if (!(await have(BINS.AtomicParsley, BINS.ffmpeg, BINS.ffprobe))) { t.skip('AtomicParsley, ffmpeg and ffprobe required'); return }
    const f = file('.m4a')
    await makeSilentM4a(f)
    const tags = { title: 'Song', lyrics: LYRICS, grouping: 'Group', bpm: '120', encoder: 'iTunes 12' }
    await driver.writeTags(f, tags)

    const atoms = await apAtoms(f)
    assert.ok(atoms.includes(`Atom "©lyr" contains: ${LYRICS}\n`), atoms)
    assert.ok(atoms.includes('Atom "©grp" contains: Group\n'), atoms)
    assert.ok(atoms.includes('Atom "tmpo" contains: 120\n'), atoms)
    assert.ok(atoms.includes('Atom "©too" contains: iTunes 12\n'), atoms)
    assert.ok(!atoms.includes('Atom "----"'), atoms)
    const probe = await ffprobeTags(f)
    assert.equal(probe.lyrics, LYRICS)
    assert.equal(probe.grouping, 'Group')

    const read = await driver.readTags(f)
    for (const [k, v] of Object.entries(tags)) assert.equal(read[k], v, k)
  })

  test('MusicBrainz and other freeform tags use Picard\'s names', async t => {
    if (!(await have(BINS.AtomicParsley, BINS.ffmpeg))) { t.skip('AtomicParsley and ffmpeg required'); return }
    const f = file('.m4a')
    await makeSilentM4a(f)
    const tags = {
      musicbrainz_recordingid: 'rec-id',
      musicbrainz_releaseid: 'rel-id',
      musicbrainz_artistid: 'art-id',
      musicbrainz_albumartistid: 'aart-id',
      musicbrainz_releasegroupid: 'rg-id',
      musicbrainz_releasetrackid: 'trk-id',
      acoustid_id: 'aid',
      acoustid_fingerprint: 'AQAA',
      releasecountry: 'GB',
      releasestatus: 'official',
      releasetype: 'album',
      key: 'Am',
      remixedby: 'Remixer',
      isrc: 'GBAAA7600001',
      replaygain_track_peak: '0.98',
    }
    await driver.writeTags(f, tags)

    const atoms = await apAtoms(f)
    for (const [name, value] of [
      ['MusicBrainz Track Id', 'rec-id'],
      ['MusicBrainz Album Id', 'rel-id'],
      ['MusicBrainz Artist Id', 'art-id'],
      ['MusicBrainz Album Artist Id', 'aart-id'],
      ['MusicBrainz Release Group Id', 'rg-id'],
      ['MusicBrainz Release Track Id', 'trk-id'],
      ['Acoustid Id', 'aid'],
      ['Acoustid Fingerprint', 'AQAA'],
      ['MusicBrainz Album Release Country', 'GB'],
      ['MusicBrainz Album Status', 'official'],
      ['MusicBrainz Album Type', 'album'],
      ['initialkey', 'Am'],
      ['REMIXER', 'Remixer'],
      ['ISRC', 'GBAAA7600001'],
      ['REPLAYGAIN_TRACK_PEAK', '0.98'],
    ]) {
      assert.ok(atoms.includes(`Atom "----" [com.apple.iTunes;${name}] contains: ${value}\n`), `${name}\n${atoms}`)
    }
    assert.equal(atoms.match(/Atom "----"/g)?.length, 15, atoms)

    const read = await driver.readTags(f)
    for (const [k, v] of Object.entries(tags)) assert.equal(read[k], v, k)
  })

  test('musicbrainz_trackid (Picard\'s name for the recording ID) goes to MusicBrainz Track Id', async t => {
    if (!(await have(BINS.AtomicParsley, BINS.ffmpeg))) { t.skip('AtomicParsley and ffmpeg required'); return }
    const f = file('.m4a')
    await makeSilentM4a(f)
    await driver.writeTags(f, { musicbrainz_trackid: 'rec-id' })
    const atoms = await apAtoms(f)
    assert.ok(atoms.includes('[com.apple.iTunes;MusicBrainz Track Id] contains: rec-id'), atoms)
    assert.equal((await driver.readTags(f)).musicbrainz_recordingid, 'rec-id')
  })

  test('reads ©lyr, ©grp and tmpo written by ffmpeg', async t => {
    if (!(await have(BINS.AtomicParsley, BINS.ffmpeg))) { t.skip('AtomicParsley and ffmpeg required'); return }
    const f = file('.m4a')
    await execFileP(BINS.ffmpeg, [
      '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-ac', '1', '-c:a', 'aac',
      '-metadata', `lyrics=${LYRICS}`, '-metadata', 'grouping=Group', '-metadata', 'tmpo=128', f,
    ])
    const tags = await driver.readTags(f)
    assert.equal(tags.lyrics, LYRICS)
    assert.equal(tags.grouping, 'Group')
    assert.equal(tags.bpm, '128')
  })

  test('reads freeform atoms in Picard\'s names written by another tool', async t => {
    if (!(await have(BINS.AtomicParsley, BINS.ffmpeg))) { t.skip('AtomicParsley and ffmpeg required'); return }
    const f = file('.m4a')
    await makeSilentM4a(f)
    await execFileP(BINS.AtomicParsley, [f,
      '--rDNSatom', 'rec-id', 'name=MusicBrainz Track Id', 'domain=com.apple.iTunes',
      '--rDNSatom', 'rel-id', 'name=MusicBrainz Album Id', 'domain=com.apple.iTunes',
      '--rDNSatom', '-7.00 dB', 'name=replaygain_track_gain', 'domain=com.apple.iTunes',
      '--overWrite'])
    const tags = await driver.readTags(f)
    assert.equal(tags.musicbrainz_recordingid, 'rec-id')
    assert.equal(tags.musicbrainz_releaseid, 'rel-id')
    assert.equal(tags.replaygain_track_gain, '-7.00 dB')
  })

  test('old freeform LYRICS and MUSICBRAINZ_* atoms are tags of their own, and stay in the file', async t => {
    if (!(await have(BINS.AtomicParsley, BINS.ffmpeg))) { t.skip('AtomicParsley and ffmpeg required'); return }
    const f = file('.m4a')
    await makeSilentM4a(f)
    await execFileP(BINS.AtomicParsley, [f,
      '--rDNSatom', 'old lyrics', 'name=LYRICS', 'domain=com.apple.iTunes',
      '--rDNSatom', 'old-rec', 'name=MUSICBRAINZ_RECORDINGID', 'domain=com.apple.iTunes',
      '--overWrite'])
    const tags = await driver.readTags(f)
    assert.equal(tags.lyrics, undefined)
    assert.equal(tags.musicbrainz_recordingid, undefined)
    assert.equal(tags['name:lyrics'], 'old lyrics')
    assert.equal(tags['name:musicbrainz_recordingid'], 'old-rec')

    await driver.writeTags(f, { ...tags, title: 'Song' })
    const atoms = await apAtoms(f)
    assert.ok(atoms.includes('[com.apple.iTunes;LYRICS] contains: old lyrics'), atoms)
    assert.ok(atoms.includes('[com.apple.iTunes;MUSICBRAINZ_RECORDINGID] contains: old-rec'), atoms)
    assert.equal((await driver.readTags(f)).title, 'Song')
  })

  test('removeTags removes ©lyr and Picard\'s freeform atoms and leaves old ones', async t => {
    if (!(await have(BINS.AtomicParsley, BINS.ffmpeg))) { t.skip('AtomicParsley and ffmpeg required'); return }
    const f = file('.m4a')
    await makeSilentM4a(f)
    await execFileP(BINS.AtomicParsley, [f, '--rDNSatom', 'old lyrics', 'name=LYRICS', 'domain=com.apple.iTunes', '--overWrite'])
    await driver.writeTags(f, { title: 'Song', lyrics: LYRICS, musicbrainz_releaseid: 'rel-id', acoustid_id: 'aid' })
    await driver.removeTags(f, ['lyrics', 'musicbrainz_releaseid'])

    const atoms = await apAtoms(f)
    assert.ok(!atoms.includes('Atom "©lyr"'), atoms)
    assert.ok(!atoms.includes('MusicBrainz Album Id'), atoms)
    assert.ok(atoms.includes('[com.apple.iTunes;LYRICS] contains: old lyrics'), atoms)
    const tags = await driver.readTags(f)
    assert.equal(tags.title, 'Song')
    assert.equal(tags.acoustid_id, 'aid')
    assert.equal(tags.lyrics, undefined)
  })
})
