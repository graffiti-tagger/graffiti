import { test, describe, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { makeTestDb } from './helpers.js'
import { seedTagSchema, getTagSchema, getReadOnlyTagKeys, upsertTrack, upsertTagDefinition, type TrackRow } from '../db.js'

describe('db — runtime tag schema & vocabularies', () => {
  let db: ReturnType<typeof makeTestDb>

  beforeEach(() => {
    db = makeTestDb()
  })

  test('seeds tag definitions, tag groups, and id3_genre vocabulary idempotently', () => {
    seedTagSchema(db)
    const first = getTagSchema(db)
    assert.ok(first.tags.length >= 40)
    assert.ok(first.groups.length >= 8)
    assert.ok(Array.isArray(first.vocabularies.id3_genre))
    assert.ok(first.vocabularies.id3_genre.length >= 120)

    seedTagSchema(db)
    const second = getTagSchema(db)
    assert.equal(second.tags.length, first.tags.length)
    assert.equal(second.groups.length, first.groups.length)
    assert.equal(second.vocabularies.id3_genre.length, first.vocabularies.id3_genre.length)
  })

  test('the old musicbrainz_trackid definition (release track ID) becomes musicbrainz_releasetrackid', () => {
    const fresh = makeTestDb()
    fresh.prepare(
      "INSERT INTO tag_definitions (key, label, group_key, sort_order, placeholder, multi_json, standard_json, native_json, notes) VALUES ('musicbrainz_trackid', 'MB Track ID', 'musicbrainz', 50, NULL, '{}', '{}', '{}', NULL)"
    ).run()
    seedTagSchema(fresh)
    const keys = getTagSchema(fresh).tags.map(t => t.key)
    assert.ok(keys.includes('musicbrainz_releasetrackid'))
    assert.ok(!keys.includes('musicbrainz_trackid'))
    assert.equal(getTagSchema(fresh).tags.find(t => t.key === 'musicbrainz_releasetrackid')?.label, 'MusicBrainz Release Track ID')
  })

  test('returns read-only tag keys including encoder and acoustid_fingerprint', () => {
    const ro = getReadOnlyTagKeys(db)
    assert.ok(ro.has('encoder'))
    assert.ok(ro.has('acoustid_fingerprint'))
    assert.ok(!ro.has('title'))
  })

  test('reflects runtime SQLite mutations in tag_definitions and tag_vocabularies', () => {
    seedTagSchema(db)
    db.prepare(
      'INSERT INTO tag_definitions (key, user_label, label, group_key, sort_order, core_field, grid_default, read_only, placeholder, multi_json, standard_json, native_json, notes) VALUES (?, ?, \'CUSTOM_RUNTIME_TAG\', ?, ?, 0, 0, 0, ?, ?, ?, ?, NULL)'
    ).run(
      'custom_runtime_tag',
      'Custom Runtime Tag',
      'content',
      999,
      '%custom_runtime_tag%',
      JSON.stringify({ vorbis: true, id3: false, mp4: false }),
      JSON.stringify({ vorbis: false, id3: false, mp4: false }),
      JSON.stringify({ vorbis: 'CUSTOM_RUNTIME_TAG', id3: 'TXXX:CUSTOM_RUNTIME_TAG', mp4: '----:com.apple.iTunes:CUSTOM_RUNTIME_TAG' })
    )
    db.prepare("INSERT INTO tag_vocabularies (vocab_key, value, sort_order) VALUES ('id3_genre', 'Runtime Synth', 9999)").run()

    const schema = getTagSchema(db)
    assert.ok(schema.tags.some(t => t.key === 'custom_runtime_tag' && t.label === 'Custom Runtime Tag'))
    assert.ok(schema.vocabularies.id3_genre.includes('Runtime Synth'))
  })
})

describe('tag display names', () => {
  let db: ReturnType<typeof makeTestDb>
  beforeEach(() => { db = makeTestDb() })
  const tag = (key: string) => getTagSchema(db).tags.find(t => t.key === key)
  const scan = (tags: Record<string, string>) => upsertTrack(db, {
    path: '/m/a.flac', format: 'flac', file_size: 1, file_mtime: 1, file_birthtime: null,
    title: 'x', artist: null, albumartist: null, album: null, tracknumber: null, discnumber: null,
    date: null, genre: null, duration: null, health_score: 100, has_cover_art: 1,
    tags_json: JSON.stringify(tags),
  } as Omit<TrackRow, 'id' | 'scanned_at'>)

  test('built-in tags are named after the tag in the file (its Vorbis comment name)', () => {
    const expected: Record<string, string> = {
      albumartist: 'Album Artist', tracknumber: 'Track Number', tracktotal: 'Track Total', disctotal: 'Disc Total',
      remixedby: 'Remixer', catalognumber: 'Catalog Number', bpm: 'BPM', isrc: 'ISRC',
      rg_track_gain: 'ReplayGain Track Gain', rg_album_peak: 'ReplayGain Album Peak',
      musicbrainz_recordingid: 'MusicBrainz Track ID', musicbrainz_releasetrackid: 'MusicBrainz Release Track ID',
      musicbrainz_releaseid: 'MusicBrainz Album ID', musicbrainz_releasegroupid: 'MusicBrainz Release Group ID',
      musicbrainz_albumartistid: 'MusicBrainz Album Artist ID', acoustid_id: 'AcoustID ID',
    }
    for (const [key, name] of Object.entries(expected)) {
      assert.equal(tag(key)?.label, name, key)
      assert.equal(tag(key)?.defaultLabel, name, key)
    }
  })

  test('a tag found in files is named by its key as found', () => {
    scan({ title: 'x', 'name:musicbrainz_recordingid': 'old', mytag: 'c' })
    assert.equal(tag('name:musicbrainz_recordingid')?.label, 'MUSICBRAINZ_RECORDINGID')
    assert.equal(tag('mytag')?.label, 'MYTAG')
  })

  test('ID3 frames and M4A atoms with no field of their own are named as found, in upper case', () => {
    scan({
      title: 'x', 'name:tyer': '2020', 'name:comm:itunnorm:eng': ' 0A', 'name:wxxx:shop': 'https://x',
      'name:soal': 'Album, The', 'name:©enc': 'Someone', 'name:----:org.example:thing': 'y',
    })
    const expected: Record<string, string> = {
      'name:tyer': 'TYER', 'name:comm:itunnorm:eng': 'COMM:ITUNNORM:ENG', 'name:wxxx:shop': 'WXXX:SHOP',
      'name:soal': 'SOAL', 'name:©enc': '©ENC', 'name:----:org.example:thing': '----:ORG.EXAMPLE:THING',
    }
    for (const [key, label] of Object.entries(expected)) {
      assert.equal(tag(key)?.label, label, key)
      assert.equal(tag(key)?.group, 'other', key)
      assert.deepEqual(tag(key)?.storage, [{ format: 'file', formats: 'In the file', name: label }], key)
      assert.equal(tag(key)?.alternateOf, undefined, key)
    }
  })

  test('the user can rename any tag, a tag found in files too, and reset it to its default', () => {
    scan({ title: 'x', 'name:musicbrainz_recordingid': 'old' })
    upsertTagDefinition(db, { key: 'musicbrainz_recordingid', label: 'Recording MBID', group: 'musicbrainz' })
    upsertTagDefinition(db, { key: 'name:musicbrainz_recordingid', label: 'Old recording ID', group: 'other' })
    assert.equal(tag('musicbrainz_recordingid')?.label, 'Recording MBID')
    assert.equal(tag('musicbrainz_recordingid')?.defaultLabel, 'MusicBrainz Track ID')
    assert.equal(tag('name:musicbrainz_recordingid')?.label, 'Old recording ID')
    assert.equal(tag('name:musicbrainz_recordingid')?.defaultLabel, 'MUSICBRAINZ_RECORDINGID')

    // Rescans and schema seeding keep the names
    scan({ title: 'y', 'name:musicbrainz_recordingid': 'old' })
    seedTagSchema(db)
    assert.equal(tag('musicbrainz_recordingid')?.label, 'Recording MBID')
    assert.equal(tag('name:musicbrainz_recordingid')?.label, 'Old recording ID')

    upsertTagDefinition(db, { key: 'musicbrainz_recordingid', label: null, group: 'musicbrainz' })
    upsertTagDefinition(db, { key: 'name:musicbrainz_recordingid', label: '', group: 'other' })
    assert.equal(tag('musicbrainz_recordingid')?.label, 'MusicBrainz Track ID')
    assert.equal(tag('name:musicbrainz_recordingid')?.label, 'MUSICBRAINZ_RECORDINGID')
  })

  test('a new key typed in Settings still has to be a plain key', () => {
    assert.throws(() => upsertTagDefinition(db, { key: 'name:tenc', label: 'X', group: 'other' }), /key/i)
  })

  test('an existing database: old default names get the new default, names the user changed are kept', () => {
    // A database from before user labels were stored apart from the default
    db.exec('DROP TABLE tag_definitions')
    db.exec(`CREATE TABLE tag_definitions (key TEXT PRIMARY KEY, label TEXT NOT NULL, group_key TEXT NOT NULL, sort_order INTEGER NOT NULL,
      core_field INTEGER NOT NULL DEFAULT 0, grid_default INTEGER NOT NULL DEFAULT 0, read_only INTEGER NOT NULL DEFAULT 0,
      placeholder TEXT, multi_json TEXT NOT NULL, standard_json TEXT NOT NULL, native_json TEXT NOT NULL, notes TEXT)`)
    const insert = db.prepare("INSERT INTO tag_definitions (key, label, group_key, sort_order, multi_json, standard_json, native_json) VALUES (?, ?, ?, ?, '{}', '{}', '{}')")
    insert.run('musicbrainz_recordingid', 'MB Recording ID', 'musicbrainz', 1)
    insert.run('tracknumber', 'Track #', 'core', 2)
    insert.run('title', 'Title', 'core', 3)
    insert.run('musicbrainz_releaseid', 'Release MBID (mine)', 'musicbrainz', 4)
    insert.run('mytag', 'MYTAG', 'other', 5)
    insert.run('name:totaltracks', 'Old totals', 'other', 6)
    insert.run('musicbrainz_albumartistid', 'MUSICBRAINZ_ALBUMARTISTID', 'other', 7)
    assert.equal(tag('musicbrainz_recordingid')?.label, 'MusicBrainz Track ID')
    assert.equal(tag('tracknumber')?.label, 'Track Number')
    assert.equal(tag('title')?.label, 'Title')
    assert.equal(tag('musicbrainz_releaseid')?.label, 'Release MBID (mine)')
    assert.equal(tag('mytag')?.label, 'MYTAG')
    assert.equal(tag('name:totaltracks')?.label, 'Old totals')
    // A standard tag listed in Other before it had a definition moves to its group
    assert.equal(tag('musicbrainz_albumartistid')?.label, 'MusicBrainz Album Artist ID')
    assert.equal(tag('musicbrainz_albumartistid')?.group, 'musicbrainz')
    // Runs once: a later name equal to an old default is the user's choice
    upsertTagDefinition(db, { key: 'tracknumber', label: 'Track #', group: 'core' })
    seedTagSchema(db)
    assert.equal(tag('tracknumber')?.label, 'Track #')
  })

  test('the schema says where each tag is stored, what an ID holds, and what a tag under another name stands for', () => {
    scan({ title: 'x', 'name:musicbrainz_recordingid': 'old', mytag: 'c' })
    const rec = tag('musicbrainz_recordingid')
    assert.deepEqual(rec?.storage?.map(s => s.name), [
      'MUSICBRAINZ_TRACKID', 'UFID (http://musicbrainz.org)', '----:com.apple.iTunes:MusicBrainz Track Id',
    ])
    assert.equal(rec?.holds, 'the MusicBrainz recording ID')
    assert.equal(rec?.alternateOf, undefined)
    const old = tag('name:musicbrainz_recordingid')
    assert.equal(old?.alternateOf, 'musicbrainz_recordingid')
    assert.equal(tag('mytag')?.alternateOf, undefined)
    assert.equal(tag('title')?.holds, undefined)
  })
})
