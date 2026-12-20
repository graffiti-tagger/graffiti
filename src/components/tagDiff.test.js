import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { sameTagValue, buildTagDiff, rowId, initialOptOuts, toggleRows, writesFor, prefsFor, diffRowIds, limitToKeys } from './tagDiff.js'

const files = [
  {
    path: '/m/01.flac', filename: '01.flac',
    current: { album: 'The White Album', albumartist: 'The Beatles', tracknumber: '1/17', title: 'Back in the USSR', date: '1968' },
    proposed: { album: 'The Beatles', albumartist: 'The Beatles', tracknumber: '1', title: 'Back in the U.S.S.R.', date: '1968-11-22', musicbrainz_releaseid: 'rel' },
  },
  {
    path: '/m/02.flac', filename: '02.flac',
    current: { album: 'The White Album', albumartist: 'The Beatles', tracknumber: '02', title: 'Dear Prudence', date: '1968' },
    proposed: { album: 'The Beatles', albumartist: 'The Beatles', tracknumber: '2', title: 'Dear Prudence', date: '1968-11-22', musicbrainz_releaseid: 'rel' },
  },
]

test('track and disc numbers compare by number, ignoring a total and leading zeros', () => {
  assert.equal(sameTagValue('tracknumber', '1/17', '1'), true)
  assert.equal(sameTagValue('tracknumber', '02', '2'), true)
  assert.equal(sameTagValue('discnumber', '2', '1'), false)
  assert.equal(sameTagValue('tracknumber', 'A1', 'A1'), true)
  assert.equal(sameTagValue('title', 'Abc', 'abc'), false)
  assert.equal(sameTagValue('title', ' Abc ', 'Abc'), true)
})

test('the diff shows only tags that change, shared ones once for the album', () => {
  const diff = buildTagDiff(files)
  assert.deepEqual(diff.album.map(r => [r.key, r.current, r.proposed, r.paths.length]), [
    ['album', 'The White Album', 'The Beatles', 2],
    ['date', '1968', '1968-11-22', 2],
    ['musicbrainz_releaseid', '', 'rel', 2],
  ])
  assert.deepEqual(diff.tracks.map(t => [t.path, t.rows.map(r => [r.key, r.current, r.proposed])]), [
    ['/m/01.flac', [['title', 'Back in the USSR', 'Back in the U.S.S.R.']]],
  ])
  assert.equal(diff.count, 2 * 3 + 1)
})

test('an empty proposed value is never a change', () => {
  const diff = buildTagDiff([{ path: 'a', filename: 'a', current: { label: 'EMI' }, proposed: { label: '' } }])
  assert.equal(diff.count, 0)
})

test('one file: every change is listed under the file', () => {
  const diff = buildTagDiff([files[0]])
  assert.equal(diff.album.length, 0)
  assert.deepEqual(diff.tracks[0].rows.map(r => r.key), ['album', 'title', 'date', 'musicbrainz_releaseid'])
})

test('everything is written unless unticked; an album row unticks every file', () => {
  const diff = buildTagDiff(files)
  let optOut = initialOptOuts(files)
  assert.equal(optOut.size, 0)
  assert.deepEqual(writesFor(diff, optOut), [
    { path: '/m/01.flac', tags: { album: 'The Beatles', date: '1968-11-22', musicbrainz_releaseid: 'rel', title: 'Back in the U.S.S.R.' } },
    { path: '/m/02.flac', tags: { album: 'The Beatles', date: '1968-11-22', musicbrainz_releaseid: 'rel' } },
  ])

  // The user keeps "The White Album": untick the album row
  const albumRow = diff.album.find(r => r.key === 'album')
  optOut = toggleRows(optOut, albumRow.paths.map(p => rowId(p, 'album')), true)
  assert.deepEqual(writesFor(diff, optOut).map(w => Object.keys(w.tags)), [
    ['date', 'musicbrainz_releaseid', 'title'],
    ['date', 'musicbrainz_releaseid'],
  ])
  // and the title change
  optOut = toggleRows(optOut, [rowId('/m/01.flac', 'title')], true)
  optOut = toggleRows(optOut, diffRowIds(diff).filter(id => id.endsWith('\ndate')), true)
  optOut = toggleRows(optOut, diffRowIds(diff).filter(id => id.endsWith('\nmusicbrainz_releaseid')), true)
  assert.deepEqual(writesFor(diff, optOut), [])

  // Tick it again
  optOut = toggleRows(optOut, [rowId('/m/01.flac', 'title')], false)
  assert.deepEqual(writesFor(diff, optOut), [{ path: '/m/01.flac', tags: { title: 'Back in the U.S.S.R.' } }])
})

test('tags the user chose to keep last time start unticked', () => {
  const withKeep = files.map(f => ({ ...f, keep: ['album'] }))
  const diff = buildTagDiff(withKeep)
  const optOut = initialOptOuts(withKeep)
  assert.deepEqual([...optOut].sort(), [rowId('/m/01.flac', 'album'), rowId('/m/02.flac', 'album')])
  assert.equal(writesFor(diff, optOut).some(w => 'album' in w.tags), false)
})

test('choices are saved: unticked tags are kept next time, written ones are cleared', () => {
  const diff = buildTagDiff(files)
  const optOut = toggleRows(new Set(), [rowId('/m/01.flac', 'title')], true)
  const { prefsToSet, prefsToClear } = prefsFor(diff, optOut)
  assert.deepEqual(prefsToSet, [{ path: '/m/01.flac', tagKey: 'title' }])
  assert.equal(prefsToClear.length, 6)
  assert.ok(prefsToClear.some(p => p.path === '/m/02.flac' && p.tagKey === 'album'))
})

test('limitToKeys: only these tags are proposed, so only they can be written', () => {
  const files = [{ path: '/a', current: { album: 'x' }, proposed: { album: 'Y', musicbrainz_releaseid: 'r1', title: 'T' } }]
  const diff = buildTagDiff(limitToKeys(files, ['musicbrainz_releaseid']))
  assert.deepEqual(diff.tracks.flatMap(t => t.rows.map(r => r.key)), ['musicbrainz_releaseid'])
  assert.equal(diff.count, 1)
  assert.deepEqual(files[0].proposed.album, 'Y')
})
