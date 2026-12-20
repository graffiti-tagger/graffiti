// Missing and surplus tracks, from the tags alone.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { releaseCheck, releaseFactsOf } from '../releaseTracks.js'

const NEW = 'rel-2007'
const OLD = 'rel-2003'

/** A track row as the album checks read it. */
function t(path: string, tags: Record<string, string>) {
  const tags_json = JSON.stringify(tags)
  return { path, title: tags.title ?? null, release_facts: releaseFactsOf({ tags_json, tracknumber: tags.tracknumber ?? null, discnumber: tags.discnumber ?? null }) }
}
const edition = (folder: string, release: string, year: string, total: number, numbers: number[], extra: Record<string, string> = {}) =>
  numbers.map(n => t(`${folder}/${String(n).padStart(2, '0')} Song ${n}.flac`, {
    title: `Song ${n}`, tracknumber: `${n}/${total}`, date: `${year}-05-01`, musicbrainz_albumid: release, ...extra,
  }))

test('release facts come from the tags: numbers, totals, IDs and year', () => {
  const facts = JSON.parse(releaseFactsOf({
    tags_json: JSON.stringify({ tracknumber: '3/9', discnumber: '1/2', musicbrainz_albumid: NEW, musicbrainz_releasetrackid: 'rt3', date: '2007-01-02' }),
  })!)
  assert.deepEqual(facts, { r: NEW, rt: 'rt3', d: 1, dt: 2, t: 3, tt: 9, y: '2007' })
  assert.deepEqual(JSON.parse(releaseFactsOf({ tags_json: JSON.stringify({ tracknumber: '4', totaltracks: '12' }) })!), { t: 4, tt: 12 })
  assert.equal(releaseFactsOf({ tags_json: '{}' }), null)
})

test('the album from the issue: 9 files of the 2007 release and 1 of the 2003 release in one folder', () => {
  const tracks = [...edition('/m/MG/Watching', NEW, '2007', 9, [1, 2, 3, 4, 5, 6, 7, 8, 9]), ...edition('/m/MG/Watching', OLD, '2003', 5, [3])]
  // The 2003 file sorts in among the others
  tracks[tracks.length - 1].path = '/m/MG/Watching/03 Song 3 (2003).flac'
  const r = releaseCheck(tracks)
  assert.equal(r.missing, null)
  assert.deepEqual(r.surplus.map(s => s.path), ['/m/MG/Watching/03 Song 3 (2003).flac'])
  assert.equal(r.surplus[0].why, 'other_release')
  assert.equal(r.mix, '9 files from the 2007 9-track release, 1 from the 2003 5-track release')
  assert.match(r.surplus[0].detail, /2003 5-track release/)
})

test('missing: the numbers of the agreed release that have no file', () => {
  const r = releaseCheck(edition('/m/A/B', NEW, '2007', 9, [1, 2, 3, 5, 6, 8, 9]))
  assert.deepEqual(r.surplus, [])
  assert.equal(r.missing?.detail, 'Missing 2 of 9: tracks 4, 7')
  assert.equal(r.missing?.count, 2)
})

test('missing on several discs, and a whole disc', () => {
  const d1 = edition('/m/A/B/CD1', NEW, '2007', 3, [1, 3], { discnumber: '1/3' })
  const d2 = edition('/m/A/B/CD2', NEW, '2007', 2, [2], { discnumber: '2/3' })
  const r = releaseCheck([...d1, ...d2])
  assert.equal(r.missing?.detail, 'Missing 2 of 5 on the discs present: disc 1 track 2; disc 2 track 1. Disc 3 has no files')
})

test('surplus: a number beyond the total, more files than the total, the same release track twice', () => {
  const beyond = releaseCheck(edition('/m/A/B', NEW, '2007', 3, [1, 2, 3, 4]))
  assert.deepEqual(beyond.surplus.map(s => [s.why, s.path.split('/').pop()]), [['beyond_total', '04 Song 4.flac']])
  assert.equal(beyond.mix, null)

  const two = edition('/m/A/B', NEW, '2007', 2, [1, 2])
  const extra = t('/m/A/B/02 Song 2 live.flac', { title: 'Song 2 (live)', tracknumber: '2/2', musicbrainz_albumid: NEW })
  const over = releaseCheck([...two, extra])
  assert.deepEqual(over.surplus.map(s => [s.why, s.path.split('/').pop()]), [['over_total', '02 Song 2 live.flac']])
  assert.match(over.surplus[0].detail, /3 files for 2 tracks/)

  const same = [
    t('/m/A/B/1.flac', { title: 'A', tracknumber: '1', musicbrainz_albumid: NEW, musicbrainz_releasetrackid: 'rt1' }),
    t('/m/A/B/1b.flac', { title: 'A', musicbrainz_albumid: NEW, musicbrainz_releasetrackid: 'rt1' }),
  ]
  assert.deepEqual(releaseCheck(same).surplus.map(s => [s.why, s.path]), [['same_release_track', '/m/A/B/1b.flac']])
})

test('two editions in folders of their own are not a mix: each is checked on its own', () => {
  const r = releaseCheck([...edition('/m/MG/W (2007)', NEW, '2007', 9, [1, 2, 3, 4, 5, 6, 7, 8, 9]), ...edition('/m/MG/W (2003)', OLD, '2003', 5, [1, 2, 3, 4, 5])])
  assert.deepEqual(r.surplus, [])
  assert.equal(r.mix, null)
  assert.equal(r.missing, null)
})

test('nothing to go on: no totals and no release IDs', () => {
  const r = releaseCheck([t('/m/A/B/1.flac', { title: 'A', tracknumber: '1' }), t('/m/A/B/3.flac', { title: 'C', tracknumber: '3' })])
  assert.deepEqual(r, { surplus: [], missing: null, mix: null })
})

test('a surplus file\'s fingerprint is its facts, not its path', () => {
  const a = releaseCheck([...edition('/m/X', NEW, '2007', 2, [1, 2]), ...edition('/m/X', OLD, '2003', 5, [3])])
  const b = releaseCheck([...edition('/m/X', NEW, '2007', 2, [1, 2]), ...edition('/m/X', OLD, '2003', 5, [3]).map(x => ({ ...x, path: '/m/X/renamed.flac' }))])
  assert.equal(a.surplus[0].fingerprint, b.surplus[0].fingerprint)
})

test('as album checks: a kept surplus file passes; another file becoming surplus shows again', async () => {
  const { albumHealth, healthPolicy } = await import('../health.js')
  const policy = healthPolicy({})
  const album = (rows: ReturnType<typeof t>[]) => rows.map(r => ({ ...r, album: 'W' }))
  const tracks = album([...edition('/m/X', NEW, '2007', 3, [1, 2, 3]), ...edition('/m/X', OLD, '2003', 5, [3])])
  const surplus = albumHealth(tracks, policy).issues.find(i => i.key === 'surplus_tracks')!
  assert.equal(surplus.tracks, 1)
  const [file] = surplus.files!
  const kept = new Map([[file.path, new Map([['surplus_tracks', file.fingerprint]])]])
  const after = albumHealth(tracks, policy, undefined, kept)
  assert.equal(after.issues.some(i => i.key === 'surplus_tracks'), false)
  assert.deepEqual(after.ignored.map(i => i.key), ['surplus_tracks'])

  const more = album([...tracks, ...edition('/m/X', OLD, '2003', 5, [4])])
  const again = albumHealth(more, policy, undefined, kept).issues.find(i => i.key === 'surplus_tracks')!
  assert.deepEqual(again.files!.map(f => f.path), ['/m/X/04 Song 4.flac'], 'the kept file stays kept')
})

test('a disc numbered on from the one before (11/10, 12/10, 13/10): a numbering style, neither surplus nor missing', () => {
  const tracks = [11, 12, 13].map(n => t(`/m/X/A Disc 2/${n}.flac`, { title: `S${n}`, tracknumber: `${n}/10`, musicbrainz_albumid: 'rel-1' }))
  const r = releaseCheck(tracks)
  assert.deepEqual(r.surplus, [])
  assert.equal(r.missing, null)
  // One file beyond the total among the others still is
  const mixed = [...edition('/m/X/A', 'rel-1', '2007', 3, [1, 2, 3]), t('/m/X/A/04 Extra.flac', { title: 'Extra', tracknumber: '4/3', musicbrainz_albumid: 'rel-1' })]
  assert.deepEqual(releaseCheck(mixed).surplus.map(s => s.why), ['beyond_total'])
})

test('release facts survive odd stored rows', () => {
  const odd = ['null', '"x"', '[1,2]', '42', '{', '{"tracknumber":{"a":1}}', '{"date":[null,5]}', '{"TRACKNUMBER":["", "  "]}', '{"disctotal":"99999999999999999999999"}']
  for (const tags_json of odd) assert.doesNotThrow(() => releaseFactsOf({ tags_json, tracknumber: null, discnumber: null }), tags_json)
  // The tracknumber column has TEXT affinity, but a number may still come back
  assert.deepEqual(JSON.parse(releaseFactsOf({ tags_json: '{}', tracknumber: 3 as unknown as string })!), { t: 3 })
  // An absurd total is no total: the missing check would list every number up to it
  const huge = [t('/m/X/A/01.flac', { title: 'S', tracknumber: '1/99999999999999999999999', musicbrainz_albumid: 'rel-1' })]
  assert.equal(releaseCheck(huge).missing, null)
})
