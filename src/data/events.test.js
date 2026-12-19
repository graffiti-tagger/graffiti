import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { eventsUrl, formatEventTime, mergeEvents, markerTone } from './events.js'

test('the events URL carries only the filters that are set', () => {
  assert.equal(eventsUrl({}), '/api/events?limit=100')
  assert.equal(eventsUrl({ level: 'warn', source: 'promote', q: ' 101ers ' }, 42),
    '/api/events?limit=100&level=warn&source=promote&q=101ers&before=42')
  assert.equal(eventsUrl({ level: 'debug', q: '  ' }), '/api/events?limit=100&level=debug')
})

test('times show the clock for today and the date for older events', () => {
  const now = new Date(2026, 11, 19, 15, 0, 0).getTime()
  assert.equal(formatEventTime(new Date(2026, 11, 19, 9, 5, 7).getTime(), now), '09:05:07')
  assert.equal(formatEventTime(new Date(2026, 11, 17, 21, 30, 0).getTime(), now), 'Dec 17 21:30')
})

test('new events are added on top without duplicates', () => {
  const current = [{ id: 5 }, { id: 4 }, { id: 3 }]
  assert.deepEqual(mergeEvents(current, [{ id: 7 }, { id: 6 }, { id: 5 }]).map(e => e.id), [7, 6, 5, 4, 3])
  assert.deepEqual(mergeEvents(current, []).map(e => e.id), [5, 4, 3])
})

test('the nav marker shows errors first, then warnings', () => {
  assert.equal(markerTone({ errors: 2, warnings: 5 }), 'error')
  assert.equal(markerTone({ errors: 0, warnings: 1 }), 'warn')
  assert.equal(markerTone({ errors: 0, warnings: 0 }), null)
  assert.equal(markerTone(null), null)
})

test('long paths are shortened to their last folders on small screens', async () => {
  const { shortPath } = await import('./events.js')
  assert.equal(shortPath('/downloads/music/The Delegators - All Aboard (2014)/12 - Nowhere To Run.flac'),
    '…/The Delegators - All Aboard (2014)/12 - Nowhere To Run.flac')
  assert.equal(shortPath('/music/A.flac'), '/music/A.flac')
  assert.equal(shortPath('/a/b/c/d.flac', 3), '…/b/c/d.flac')
  assert.equal(shortPath(null), '')
})
