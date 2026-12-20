import { test } from 'node:test'
import assert from 'node:assert/strict'
import { albumTagValues, albumMoreKeys, planAlbumEdit, groupPlan, planWrites, editId, lacksReplayGain } from './albumTags.js'

const track = (path, tags) => ({ path, tags })
const tracks = [
  track('/a/01.flac', { album: 'Demos', albumartist: 'Dov', genre: '', label: 'Self', title: 'One', tracknumber: '1', comment: 'x' }),
  track('/a/02.flac', { album: 'Demos', albumartist: 'Dov', label: 'Other', title: 'Two', tracknumber: '2', rg_track_gain: '-7 dB' }),
]

test('albumTagValues: one value, values that vary, and empty', () => {
  const v = albumTagValues(tracks, ['album', 'label', 'genre', 'date'])
  assert.deepEqual(v.album, { value: 'Demos', varies: false, empty: false })
  assert.deepEqual(v.label, { value: '', varies: true, empty: false })
  assert.deepEqual(v.genre, { value: '', varies: false, empty: true })
  assert.deepEqual(v.date, { value: '', varies: false, empty: true })
})

test('albumTagValues: lists read as text', () => {
  const v = albumTagValues([track('/1', { genre: ['Rock', 'Pop'] }), track('/2', { genre: 'Rock; Pop' })], ['genre'])
  assert.deepEqual(v.genre, { value: 'Rock; Pop', varies: false, empty: false })
})

test('albumMoreKeys: other tags the album has, without per-track ones', () => {
  assert.deepEqual(albumMoreKeys(tracks, ['album', 'albumartist', 'genre', 'label']), ['comment'])
  assert.deepEqual(albumMoreKeys(tracks, ['album'], { hidden: k => k === 'comment' }), ['albumartist', 'label'])
})

test('planAlbumEdit: filling empty tags needs no review', () => {
  const plan = planAlbumEdit(tracks, { genre: 'Lo-fi' })
  assert.equal(plan.replaces, false)
  assert.deepEqual(plan.files.map(f => [f.filename, f.rows]), [
    ['01.flac', [{ key: 'genre', current: '', proposed: 'Lo-fi', replaces: false }]],
    ['02.flac', [{ key: 'genre', current: '', proposed: 'Lo-fi', replaces: false }]],
  ])
})

test('planAlbumEdit: replacing a value needs review; files that already have it are left out', () => {
  const plan = planAlbumEdit(tracks, { label: 'Self' })
  assert.equal(plan.replaces, true)
  assert.deepEqual(plan.files.map(f => [f.path, f.rows]), [
    ['/a/02.flac', [{ key: 'label', current: 'Other', proposed: 'Self', replaces: true }]],
  ])
})

test('planAlbumEdit: clearing a value is a replacement; track numbers compare as numbers', () => {
  assert.equal(planAlbumEdit(tracks, { album: '' }).replaces, true)
  const nums = [track('/1', { disctotal: '01' })]
  assert.deepEqual(planAlbumEdit(nums, { disctotal: '1' }).files, [])
})

test('groupPlan lists a change made the same way to every file once', () => {
  const plan = planAlbumEdit(tracks, { genre: 'Lo-fi', label: 'Self' })
  const g = groupPlan(plan, tracks.length)
  assert.deepEqual(g.album, [{ key: 'genre', current: '', proposed: 'Lo-fi', replaces: false, paths: ['/a/01.flac', '/a/02.flac'] }])
  assert.deepEqual(g.tracks.map(t => [t.path, t.rows.map(r => r.key)]), [['/a/02.flac', ['label']]])
})

test('planWrites leaves out unticked changes and files with nothing left', () => {
  const plan = planAlbumEdit(tracks, { genre: 'Lo-fi', label: 'Self' })
  assert.deepEqual(planWrites(plan, new Set()), [
    { path: '/a/01.flac', tags: { genre: 'Lo-fi' } },
    { path: '/a/02.flac', tags: { genre: 'Lo-fi', label: 'Self' } },
  ])
  const optOut = new Set([editId('/a/01.flac', 'genre')])
  assert.deepEqual(planWrites(plan, optOut), [{ path: '/a/02.flac', tags: { genre: 'Lo-fi', label: 'Self' } }])
})

test('lacksReplayGain: some track has no track gain', () => {
  assert.equal(lacksReplayGain(tracks), true)
  assert.equal(lacksReplayGain([track('/1', { rg_track_gain: '-1 dB' })]), false)
  assert.equal(lacksReplayGain([track('/1', { rg_track_gain: '' })]), true)
})

test('an artist edit is planned like an album edit: review only when it replaces a value', () => {
  const files = [
    { path: '/a/1.flac', tags: { albumartist: 'Bach', artist: 'Bach' } },
    { path: '/a/2.flac', tags: { albumartist: 'Bach', artist: '' } },
  ]
  const renamed = planAlbumEdit(files, { albumartist: 'J. S. Bach' })
  assert.equal(renamed.replaces, true)
  assert.equal(renamed.files.length, 2)
  const filled = planAlbumEdit(files, { artist: 'Bach' })
  assert.equal(filled.replaces, false)
  assert.deepEqual(planWrites(filled, new Set()), [{ path: '/a/2.flac', tags: { artist: 'Bach' } }])
})
