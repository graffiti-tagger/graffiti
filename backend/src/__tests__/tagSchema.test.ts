import { test, describe, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { makeTestDb } from './helpers.js'
import { seedTagSchema, getTagSchema, getReadOnlyTagKeys } from '../db.js'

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
    assert.equal(getTagSchema(fresh).tags.find(t => t.key === 'musicbrainz_releasetrackid')?.label, 'MB Release Track ID')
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
      'INSERT INTO tag_definitions (key, label, group_key, sort_order, core_field, grid_default, read_only, placeholder, multi_json, standard_json, native_json, notes) VALUES (?, ?, ?, ?, 0, 0, 0, ?, ?, ?, ?, NULL)'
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
