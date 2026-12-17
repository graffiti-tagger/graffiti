import { test, describe, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { makeTestDb } from './helpers.js'
import {
  getTagSchema, getReadOnlyTagKeys, blockedReadOnlyKeys, upsertTagDefinition, deleteTagDefinition,
  upsertTagGroup, deleteTagGroup,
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

describe('built-in tags and groups', () => {
  test('a built-in tag cannot be deleted (it would come straight back)', () => {
    assert.throws(() => deleteTagDefinition(db, 'title'), /built-in/i)
    assert.ok(tag('title'))
  })

  test('a custom tag can be deleted', () => {
    upsertTagDefinition(db, { key: 'mood_custom', label: 'Mood', group: tag('title')!.group, placeholder: null })
    deleteTagDefinition(db, 'mood_custom')
    assert.equal(tag('mood_custom'), undefined)
  })

  test('a group still used by tags cannot be deleted', () => {
    upsertTagGroup(db, { key: 'mine', label: 'Mine' })
    upsertTagDefinition(db, { key: 'foo', label: 'Foo', group: 'mine', placeholder: null })
    assert.throws(() => deleteTagGroup(db, 'mine'), /in use/i)
    deleteTagDefinition(db, 'foo')
    deleteTagGroup(db, 'mine')
    assert.ok(!getTagSchema(db).groups.some(g => g.key === 'mine'))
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
