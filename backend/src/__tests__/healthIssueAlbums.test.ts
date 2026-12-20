// Albums per issue, for the Dashboard's health card. The Health page asks
// health-issues for each album's tracks and adds them up; this must agree.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { makeTestDb } from './helpers.js'
import { upsertTrack, getHealthIssueAlbums, getUnhealthyAlbumTracks, getTrackByPath } from '../db.js'
import { computeHealth, healthIssues, healthPolicy } from '../pipeline/health.js'

type Track = Parameters<typeof upsertTrack>[1]

test('counts each issue once per album, as the Health page does', () => {
  const db = makeTestDb()
  const ts = { title: 'mandatory', cover_art: 'mandatory' } as const
  const P = healthPolicy({ tagSettings: ts })
  let n = 0
  const add = (albumartist: string, album: string, tags: Record<string, string>, art: 0 | 1) => {
    const tags_json = JSON.stringify(tags)
    upsertTrack(db, {
      path: `/m/${++n}.flac`, format: 'flac', file_size: 1, file_mtime: 1, file_birthtime: 1,
      title: tags.title ?? null, artist: null, albumartist, album, tracknumber: null, discnumber: null, date: null, genre: null,
      duration: null, tags_json, has_cover_art: art, health_score: computeHealth(tags_json, art === 1, P),
    } as Track)
  }
  add('A', 'One', { title: 't' }, 0)
  add('A', 'One', {}, 0)
  add('B', 'Two', { title: 't' }, 0)
  add('C', 'Three', {}, 1)
  add('D', 'Fine', { title: 't' }, 1)
  // Album gain differs: an album check
  add('E', 'Gain', { title: 't', replaygain_album_gain: '-7 dB' }, 1)
  add('E', 'Gain', { title: 't', replaygain_album_gain: '-6 dB' }, 1)

  // The Health page's way: health-issues per album, added up
  const byAlbum = new Map<string, string[]>()
  for (const t of getUnhealthyAlbumTracks(db, P)) {
    const k = `${t.albumartist}\u0000${t.album}`
    byAlbum.set(k, [...(byAlbum.get(k) ?? []), t.path])
  }
  const expected = new Map<string, { albums: number; tracks: number }>()
  for (const paths of byAlbum.values()) {
    for (const i of healthIssues(paths.map(p => getTrackByPath(db, p)!), P).issues) {
      const e = expected.get(i.key) ?? { albums: 0, tracks: 0 }
      expected.set(i.key, { albums: e.albums + 1, tracks: e.tracks + i.missing })
    }
  }

  const got = getHealthIssueAlbums(db, P)
  assert.deepEqual(new Map(got.map(i => [i.key, { albums: i.albums, tracks: i.tracks }])), expected)
  assert.deepEqual(got.map(i => i.key), ['cover_art', 'title', 'album_gain_differs'], 'most albums first, then most tracks')
  assert.equal(got.find(i => i.key === 'cover_art')!.label, 'Front cover')
  assert.equal(got.find(i => i.key === 'title')!.label, undefined, 'tags are named by the UI')
})

test('no issues: an empty list', () => {
  assert.deepEqual(getHealthIssueAlbums(makeTestDb(), healthPolicy({})), [])
})
