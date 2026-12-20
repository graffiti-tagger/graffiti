// A file's tags and the tag schema.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { tagRoutes } from '../tags.js'
import { getDb, getTagSchema, getTrackByPath } from '../../db.js'
import { readTags } from '../../tagWriter.js'
import { setupEnv, routeApp, flacFile, canTagFlac, badRequest } from './routeHelpers.js'

const env = await setupEnv('tags')
after(env.cleanup)

const url = (p: string) => `/api/tags?path=${encodeURIComponent(p)}`

test('GET /api/tags reads a file; PUT writes it and updates the index', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const file = await flacFile(join(env.library, 'A', '01.flac'), { title: 'Old', artist: 'Someone' })
  const app = await routeApp(tagRoutes)
  const got = (await app.inject({ url: url(file) })).json()
  assert.equal(got.tags.title, 'Old')
  assert.equal(got.logicalTags.artist, 'Someone')

  const put = await app.inject({ method: 'PUT', url: url(file), payload: { title: 'New', genre: ['Rock', 'Pop'] } })
  assert.equal(put.statusCode, 204)
  assert.equal((await readTags(file)).title, 'New')
  assert.equal(getTrackByPath(getDb(), file)?.title, 'New')
})

test('GET and PUT /api/tags refuse invalid input', async () => {
  const app = await routeApp(tagRoutes)
  assert.match(badRequest(await app.inject({ url: '/api/tags' })), /must have required property 'path'/)
  assert.match(badRequest(await app.inject({ method: 'PUT', url: url(join(env.library, 'x.flac')), payload: { title: 3 } })), /title must be string,array/)
  assert.match(badRequest(await app.inject({ method: 'PUT', url: url(join(env.library, 'x.flac')), payload: { genre: ['Rock', 1] } })), /genre\/1 must be string/)
  assert.equal((await app.inject({ url: url('/etc/passwd') })).statusCode, 403)
})

test('PUT /api/tags refuses read-only tags', async () => {
  const app = await routeApp(tagRoutes)
  const readOnly = getTagSchema(getDb()).tags.find(t => t.readOnly)
  assert.ok(readOnly, 'the built-in schema has a read-only tag')
  const error = badRequest(await app.inject({ method: 'PUT', url: url(join(env.library, 'x.flac')), payload: { [readOnly.key]: 'x' } }))
  assert.match(error, /read-only/)
})

test('tag schema: read, save and delete a definition, add a vocabulary value', async () => {
  const app = await routeApp(tagRoutes)
  const schema = (await app.inject({ url: '/api/tags/schema' })).json()
  const group = schema.groups[0].key
  assert.equal((await app.inject({ method: 'PUT', url: '/api/tags/schema/definitions', payload: { key: 'listening_note', label: 'Listening note', group } })).statusCode, 204)
  assert.ok(getTagSchema(getDb()).tags.some(t => t.key === 'listening_note'))
  assert.equal((await app.inject({ method: 'PUT', url: '/api/tags/schema/vocabularies', payload: { vocabKey: 'moods', value: 'Calm' } })).statusCode, 204)
  assert.equal((await app.inject({ method: 'DELETE', url: '/api/tags/schema/definitions', payload: { key: 'listening_note' } })).statusCode, 204)
  assert.ok(!getTagSchema(getDb()).tags.some(t => t.key === 'listening_note'))
})

test('tag schema routes refuse invalid input', async () => {
  const app = await routeApp(tagRoutes)
  const group = getTagSchema(getDb()).groups[0].key
  assert.match(badRequest(await app.inject({ method: 'PUT', url: '/api/tags/schema/definitions', payload: { key: 'mood' } })), /group/)
  assert.match(badRequest(await app.inject({ method: 'PUT', url: '/api/tags/schema/definitions', payload: { key: 'mood', group, label: 5 } })), /label must be string,null/)
  assert.match(badRequest(await app.inject({ method: 'PUT', url: '/api/tags/schema/definitions', payload: { key: 'mood', group, sortOrder: 'first' } })), /sortOrder must be integer/)
  assert.equal(badRequest(await app.inject({ method: 'PUT', url: '/api/tags/schema/definitions', payload: { key: 'mood', group: 'nope' } })), 'unknown group "nope"')
  assert.match(badRequest(await app.inject({ method: 'DELETE', url: '/api/tags/schema/definitions', payload: {} })), /key/)
  assert.match(badRequest(await app.inject({ method: 'PUT', url: '/api/tags/schema/vocabularies', payload: { vocabKey: 'moods', value: '' } })), /value must NOT have fewer than 1 characters/)
})

test('tag mappings: make a tag with its own FLAC name, preview, apply, reset', async t => {
  if (!(await canTagFlac())) return t.skip('needs metaflac and ffmpeg')
  const file = await flacFile(join(env.library, 'M', '01.flac'), { feeling: 'Calm' })
  const app = await routeApp(tagRoutes)
  const change = { kind: 'set', key: 'feel', keys: { vorbis: 'FEELING' } }
  // A tag that doesn't exist needs a name
  assert.match(badRequest(await app.inject({ method: 'POST', url: '/api/tags/mappings/preview', payload: { change } })), /give a name/)
  const preview = (await app.inject({ method: 'POST', url: '/api/tags/mappings/preview', payload: { change, label: 'Feel' } })).json()
  assert.deepEqual(preview.moves, [{ from: 'feeling', to: 'feel', files: 1 }])
  assert.equal(JSON.parse(getTrackByPath(getDb(), file)!.tags_json).feeling, 'Calm')

  const applied = await app.inject({ method: 'POST', url: '/api/tags/mappings', payload: { change, label: 'Feel', group: 'content' } })
  assert.deepEqual(applied.json(), { tracks: 1 })
  assert.equal(JSON.parse(getTrackByPath(getDb(), file)!.tags_json).feel, 'Calm')
  const tag = getTagSchema(getDb()).tags.find(x => x.key === 'feel')
  assert.equal(tag?.label, 'Feel')
  assert.equal(tag?.storage?.[0].name, 'FEELING')
  assert.equal((await readTags(file)).feel, 'Calm')
  assert.match(badRequest(await app.inject({ method: 'DELETE', url: '/api/tags/schema/definitions', payload: { key: 'feel' } })), /reset them/)

  const reset = await app.inject({ method: 'POST', url: '/api/tags/mappings', payload: { change: { kind: 'reset', key: 'feel' } } })
  assert.deepEqual(reset.json(), { tracks: 1 })
  assert.equal(JSON.parse(getTrackByPath(getDb(), file)!.tags_json).feeling, 'Calm')
  assert.equal((await readTags(file)).feeling, 'Calm')
})

test('tag mapping routes refuse invalid input', async () => {
  const app = await routeApp(tagRoutes)
  const post = (payload: unknown) => app.inject({ method: 'POST', url: '/api/tags/mappings/preview', payload: payload as object })
  assert.match(badRequest(await post({ change: { kind: 'set', key: 'mood', keys: { id3: 'TRCK' } } })), /TXXX/)
  assert.match(badRequest(await post({ change: { kind: 'set', key: 'title', keys: { id3: 'TXXX:x' } } })), /keeps the names/)
  assert.match(badRequest(await post({ change: { kind: 'reset' } })), /which tag/)
  assert.equal((await post({ change: { kind: 'other' } })).statusCode, 400)
})
