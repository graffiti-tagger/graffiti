import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { lookupPlan, caaStatus, itunesStatus, bestMatchState, searchedFor } from './artSearch.js'

const RID = 'r-1', GID = 'g-1'
const img = imageId => ({ imageId, types: ['Front'], pictureType: 3, thumbUrl: `/t/${imageId}` })
const words = { artist: 'The Clash', album: 'The Singles (Boxset)', year: '', barcode: '' }
// The tags read so far: the first track only (complete: false), or every track
const firstOnly = (over = {}) => ({ complete: false, firstHasIds: false, ...words, ...over })
const all = (status, over = {}) => ({ complete: true, status, ...words, ...over })
const noIds = { releaseId: '', releaseGroupId: '', withId: 0, total: 66, distinct: 0 }
const withIds = { releaseId: RID, releaseGroupId: GID, withId: 66, total: 66, distinct: 1 }

test('lookupPlan: no release IDs on the first track starts the keyword searches before the rest are read', () => {
  assert.deepEqual(lookupPlan({ info: firstOnly(), itunesOn: true, pictureType: 3 }), { archive: false, search: true, itunes: true })
  assert.deepEqual(lookupPlan({ info: firstOnly(), itunesOn: false, pictureType: 3 }), { archive: false, search: true, itunes: false })
})

test('lookupPlan: waits for every track while the first track has a release ID', () => {
  assert.equal(lookupPlan({ info: null, itunesOn: true, pictureType: 3 }), null)
  assert.equal(lookupPlan({ info: firstOnly({ firstHasIds: true }), itunesOn: true, pictureType: 3 }), null)
})

test('lookupPlan: release IDs look up the release; no IDs search by artist and album; iTunes only for the front cover', () => {
  assert.deepEqual(lookupPlan({ info: all(withIds), itunesOn: true, pictureType: 3 }), { archive: true, search: false, itunes: true })
  assert.deepEqual(lookupPlan({ info: all(noIds), itunesOn: true, pictureType: 3 }), { archive: false, search: true, itunes: true })
  assert.deepEqual(lookupPlan({ info: all(noIds), itunesOn: true, pictureType: 4 }), { archive: false, search: true, itunes: false })
  // Nothing to search by
  assert.deepEqual(lookupPlan({ info: all(noIds, { artist: '', album: '' }), itunesOn: true, pictureType: 3 }), { archive: false, search: false, itunes: false })
  // A barcode is enough for Apple
  assert.deepEqual(lookupPlan({ info: all(noIds, { artist: '', album: '', barcode: '5099749' + '12345' }), itunesOn: true, pictureType: 3 }), { archive: false, search: false, itunes: true })
})

test('searchedFor: the words searched, and the retry without edition words', () => {
  assert.equal(searchedFor(words), 'searched: The Clash – The Singles (Boxset)')
  assert.equal(searchedFor(words, 'The Singles'), 'searched: The Clash – The Singles (Boxset), then “The Singles”')
})

test('caaStatus: not searched yet when the search is not started', () => {
  assert.deepEqual(caaStatus({ started: false, info: all(noIds) }), { kind: 'idle', text: 'Not searched yet' })
})

test('caaStatus: searching while the IDs are read, while a lookup runs, and before a planned one starts', () => {
  assert.equal(caaStatus({ started: true, info: null }).kind, 'searching')
  assert.equal(caaStatus({ started: true, info: firstOnly({ firstHasIds: true }) }).kind, 'searching')
  assert.equal(caaStatus({ started: true, info: all(withIds), archiveLoading: true }).kind, 'searching')
  assert.equal(caaStatus({ started: true, info: all(noIds), search: { loading: true } }).kind, 'searching')
  assert.equal(caaStatus({ started: true, info: all(noIds) }).text, 'Searching…')
})

test('caaStatus: images found across the release, its group and the keyword search', () => {
  const s = caaStatus({
    started: true, info: all(withIds),
    archive: { release: { releaseId: RID, images: [img('1'), img('2')] }, releaseGroup: null },
    search: { releases: [{ id: 'x', images: [img('3')] }], searched: 4 },
  })
  assert.deepEqual(s, { kind: 'found', count: 3, text: '3 images found' })
  assert.equal(caaStatus({ started: true, info: all(noIds), search: { releases: [{ id: 'x', images: [img('3')] }], searched: 1 } }).text, '1 image found')
})

test('caaStatus: nothing found says what was searched', () => {
  const s = caaStatus({ started: true, info: all(noIds), search: { releases: [], searched: 3, retriedAs: 'The Singles' } })
  assert.equal(s.kind, 'nothing')
  assert.equal(s.text, 'Nothing found')
  assert.equal(s.query, 'searched: The Clash – The Singles (Boxset), then “The Singles”')
  const byId = caaStatus({ started: true, info: all(withIds), archive: { release: null, releaseGroup: null } })
  assert.equal(byId.kind, 'nothing')
  assert.equal(byId.query, 'searched: the release ID')
  const none = caaStatus({ started: true, info: all(noIds, { artist: '', album: '' }) })
  assert.equal(none.kind, 'nothing')
  assert.match(none.query, /no release IDs and no artist or album/)
})

test('caaStatus: an error with what to retry', () => {
  assert.deepEqual(caaStatus({ started: true, info: all(withIds), archiveError: 'Could not reach the Cover Art Archive' }),
    { kind: 'error', text: 'Could not reach the Cover Art Archive', retry: 'archive' })
  assert.deepEqual(caaStatus({ started: true, info: all(noIds), search: { error: 'MusicBrainz search failed' } }),
    { kind: 'error', text: 'Search failed: MusicBrainz search failed', retry: 'search' })
})

test('caaStatus: loads started from Show more options are marked as background', () => {
  const archive = { release: { releaseId: RID, images: [img('1')] }, releaseGroup: null }
  const s = caaStatus({ started: true, info: all(withIds), archive, archiveLoading: 'more', search: { loading: true, background: true } })
  assert.equal(s.kind, 'searching')
  assert.equal(s.background, true)
  assert.equal(caaStatus({ started: true, info: all(withIds), archive, archiveLoading: true }).background, undefined)
})

test('itunesStatus: turned off, not searched yet, searching, found, nothing, error', () => {
  assert.deepEqual(itunesStatus({ on: false, started: true, info: all(noIds), pictureType: 3 }), { kind: 'off', text: 'Turned off in Settings' })
  assert.equal(itunesStatus({ on: true, started: false, info: all(noIds), pictureType: 3 }).kind, 'idle')
  assert.equal(itunesStatus({ on: true, started: true, info: null, pictureType: 3 }).kind, 'searching')
  assert.equal(itunesStatus({ on: true, started: true, info: all(noIds), itunes: { loading: true }, pictureType: 3 }).kind, 'searching')
  assert.deepEqual(itunesStatus({ on: true, started: true, info: all(noIds), itunes: { enabled: true, albums: [{}, {}] }, pictureType: 3 }),
    { kind: 'found', count: 2, text: '2 images found' })
  const nothing = itunesStatus({ on: true, started: true, info: all(noIds), itunes: { enabled: true, albums: [] }, pictureType: 3 })
  assert.equal(nothing.kind, 'nothing')
  assert.equal(nothing.query, 'searched: The Clash – The Singles (Boxset)')
  assert.deepEqual(itunesStatus({ on: true, started: true, info: all(noIds), itunes: { error: 'down' }, pictureType: 3 }),
    { kind: 'error', text: 'Apple iTunes search failed: down', retry: 'itunes' })
  // Only front covers
  const back = itunesStatus({ on: true, started: true, info: all(noIds), pictureType: 4 })
  assert.equal(back.kind, 'nothing')
  assert.equal(back.query, 'Apple iTunes only has front covers')
})

test('bestMatchState: waits for every running source before showing the best match', () => {
  const searching = { kind: 'searching', text: 'Searching…' }
  const found = { kind: 'found', count: 1, text: '1 image found' }
  const best = { key: 'r/1' }
  assert.equal(bestMatchState({ caa: found, itunes: searching }, best).kind, 'searching')
  assert.equal(bestMatchState({ caa: searching, itunes: { kind: 'off' } }, null).kind, 'searching')
  assert.equal(bestMatchState({ caa: found, itunes: found }, best).kind, 'best')
  // Show more options loads in the background: the best match stays
  assert.equal(bestMatchState({ caa: { ...searching, background: true }, itunes: found }, best).kind, 'best')
})

test('bestMatchState: not searched yet when nothing was started', () => {
  assert.equal(bestMatchState({ caa: { kind: 'idle' }, itunes: { kind: 'idle' } }, null).kind, 'idle')
  assert.equal(bestMatchState({ caa: { kind: 'idle' }, itunes: { kind: 'off' } }, null).kind, 'idle')
})

test('bestMatchState: none found, with the reason per source', () => {
  const caa = { kind: 'nothing', query: 'searched: The Clash – The Singles' }
  assert.deepEqual(bestMatchState({ caa, itunes: { kind: 'off' }, hasIds: false }, null),
    { kind: 'none', reason: 'no release IDs, and the keyword search found nothing' })
  assert.deepEqual(bestMatchState({ caa, itunes: { kind: 'nothing' }, hasIds: false }, null),
    { kind: 'none', reason: 'no release IDs, and the keyword search found nothing; Apple iTunes found nothing' })
  assert.deepEqual(bestMatchState({ caa, itunes: { kind: 'error' }, hasIds: true }, null),
    { kind: 'none', reason: 'the Cover Art Archive has nothing for the release; the Apple iTunes search failed' })
  assert.deepEqual(bestMatchState({ caa: { kind: 'error' }, itunes: { kind: 'off' }, hasIds: true }, null),
    { kind: 'none', reason: 'the Cover Art Archive search failed' })
  // Found images, but none of the wanted type
  assert.deepEqual(bestMatchState({ caa: { kind: 'found', count: 2 }, itunes: { kind: 'off' }, hasIds: true }, null),
    { kind: 'none', reason: 'none of the images found is of this type' })
})
