import { test, describe, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { makeTestDb } from './helpers.js'
import {
  getTagSchema, getReadOnlyTagKeys, blockedReadOnlyKeys, upsertTagDefinition, deleteTagDefinition, TagSchemaError,
} from '../db.js'

let db: ReturnType<typeof makeTestDb>
beforeEach(() => { db = makeTestDb() })
const tag = (key: string) => getTagSchema(db).tags.find(t => t.key === key)

describe('saving a tag from Settings only changes what the form edits', () => {
  test('renaming a read-only built-in keeps it read-only', () => {
    upsertTagDefinition(db, { key: 'encoder', label: 'Encoded by', group: tag('encoder')!.group, placeholder: null })
    assert.ok(getReadOnlyTagKeys(db).has('encoder'))
    assert.equal(tag('encoder')?.label, 'Encoded by')
  })

  test('renaming a core field keeps its grid, sort and format settings', () => {
    const before = tag('title')!
    upsertTagDefinition(db, { key: 'title', label: 'Track title', group: before.group, placeholder: null })
    const after = tag('title')!
    assert.equal(after.label, 'Track title')
    assert.deepEqual({ ...after, label: before.label }, before)
  })
})

describe('tags found in files', () => {
  // A scan lists a tag found in files under its own name ("name:tenc",
  // "encoded-by"), which a key typed in Settings could not use
  const found = (key: string) => {
    getTagSchema(db)
    db.prepare(`INSERT INTO tag_definitions (key, label, group_key, sort_order, placeholder, multi_json, standard_json, native_json, notes)
      VALUES (?, ?, 'other', 999, NULL, '{}', '{}', '{}', NULL)`).run(key, key.toUpperCase())
  }

  test('can be renamed and moved to another group', () => {
    for (const key of ['name:tenc', 'name:comm:itunnorm:eng', 'encoded-by', 'name:©enc']) {
      found(key)
      upsertTagDefinition(db, { key, label: 'Renamed', group: tag('title')!.group, placeholder: null })
      assert.equal(tag(key)?.label, 'Renamed')
      assert.equal(tag(key)?.group, tag('title')!.group)
    }
  })

  test('a new tag still needs a plain key', () => {
    assert.throws(() => upsertTagDefinition(db, { key: 'name:tenc', label: 'X', group: tag('title')!.group, placeholder: null }), TagSchemaError)
  })
})

describe('built-in tags', () => {
  test('a built-in tag cannot be deleted (it would come straight back)', () => {
    assert.throws(() => deleteTagDefinition(db, 'title'), /built-in/i)
    assert.ok(tag('title'))
  })

  test('a custom tag can be deleted', () => {
    upsertTagDefinition(db, { key: 'mood_custom', label: 'Mood', group: tag('title')!.group, placeholder: null })
    deleteTagDefinition(db, 'mood_custom')
    assert.equal(tag('mood_custom'), undefined)
  })
})

describe('tag keys', () => {
  test('keys must be lower-case letters, digits and underscores', () => {
    for (const key of ['Mood', 'my tag', 'a=b', 'x\ny', '', '1abc']) {
      assert.throws(() => upsertTagDefinition(db, { key, label: 'X', group: tag('title')!.group, placeholder: null }), /key/i, JSON.stringify(key))
    }
  })
})

describe('read-only tags cannot be written under another name or case', () => {
  test('aliases and upper case are blocked', () => {
    assert.deepEqual(blockedReadOnlyKeys(db, ['ACOUSTID_FINGERPRINT', 'encoded_by', 'Encoder', 'title']),
      ['ACOUSTID_FINGERPRINT', 'encoded_by', 'Encoder'])
  })
})

describe('per-format tag settings are not part of the schema', () => {
  test('tags carry no nativeKey, multi or standard, even from rows that stored them', () => {
    db.prepare(
      "INSERT INTO tag_definitions (key, label, group_key, sort_order, placeholder, multi_json, standard_json, native_json) VALUES ('old_custom', 'Old', 'content', 999, NULL, ?, ?, ?)"
    ).run('{"vorbis":true}', '{"vorbis":false}', '{"vorbis":"OLD_CUSTOM"}')
    upsertTagDefinition(db, { key: 'new_custom', label: 'New', group: 'content', placeholder: null })
    for (const t of getTagSchema(db).tags) {
      for (const field of ['nativeKey', 'multi', 'standard']) assert.ok(!(field in t), `${t.key} has ${field}`)
    }
    assert.ok(tag('old_custom'))
  })
})
