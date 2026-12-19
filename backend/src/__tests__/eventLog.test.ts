import { test } from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import {
  ensureEventTable, writeEvent, queryEvents, eventSources, clearEvents, pruneEvents,
  errorsSince, isLogLevel,
} from '../eventLog.js'

function db() {
  const d = new Database(':memory:')
  ensureEventTable(d)
  return d
}

test('events below the configured level are not stored', () => {
  const d = db()
  writeEvent(d, 'warn', { level: 'debug', source: 'promote', message: 'checking paths' })
  writeEvent(d, 'warn', { level: 'info', source: 'promote', message: 'moved 10 files' })
  writeEvent(d, 'warn', { level: 'warn', source: 'promote', message: 'file left in inbox' })
  writeEvent(d, 'warn', { level: 'error', source: 'promote', message: 'EACCES' })
  assert.deepEqual(queryEvents(d, {}).events.map(e => e.message), ['EACCES', 'file left in inbox'])
})

test('newest first, with level, source, path and details', () => {
  const d = db()
  writeEvent(d, 'debug', { level: 'info', source: 'batch', message: 'job started' }, 1000)
  writeEvent(d, 'debug', { level: 'error', source: 'promote', message: 'not moved', path: '/inbox/A/01.flac', details: { code: 'EACCES' } }, 2000)
  const [latest, first] = queryEvents(d, {}).events
  assert.equal(latest.message, 'not moved')
  assert.equal(latest.level, 'error')
  assert.equal(latest.source, 'promote')
  assert.equal(latest.path, '/inbox/A/01.flac')
  assert.deepEqual(latest.details, { code: 'EACCES' })
  assert.equal(latest.ts, 2000)
  assert.equal(first.details, null)
})

test('filter by minimum level, source and text, and page with "before"', () => {
  const d = db()
  for (let i = 1; i <= 5; i++) writeEvent(d, 'debug', { level: 'info', source: 'watcher', message: `scan ${i}` })
  writeEvent(d, 'debug', { level: 'warn', source: 'promote', message: 'left in inbox', path: '/inbox/Strummer/01.flac' })
  writeEvent(d, 'debug', { level: 'debug', source: 'process', message: 'fingerprinting' })

  assert.deepEqual(queryEvents(d, { minLevel: 'warn' }).events.map(e => e.message), ['left in inbox'])
  assert.equal(queryEvents(d, { source: 'watcher' }).events.length, 5)
  // Text search covers message and path, case-insensitively
  assert.deepEqual(queryEvents(d, { q: 'strummer' }).events.map(e => e.message), ['left in inbox'])
  assert.deepEqual(queryEvents(d, { q: 'SCAN 3' }).events.map(e => e.message), ['scan 3'])

  const page1 = queryEvents(d, { source: 'watcher', limit: 2 })
  assert.deepEqual(page1.events.map(e => e.message), ['scan 5', 'scan 4'])
  assert.equal(page1.hasMore, true)
  const page3 = queryEvents(d, { source: 'watcher', limit: 2, before: queryEvents(d, { source: 'watcher', limit: 4 }).events[3].id })
  assert.deepEqual(page3.events.map(e => e.message), ['scan 1'])
  assert.equal(page3.hasMore, false)
})

test('text search treats % and _ literally', () => {
  const d = db()
  writeEvent(d, 'debug', { level: 'info', source: 'x', message: '100% health' })
  writeEvent(d, 'debug', { level: 'info', source: 'x', message: '1000 health' })
  assert.deepEqual(queryEvents(d, { q: '100%' }).events.map(e => e.message), ['100% health'])
})

test('sources, clearing and counting errors since an event', () => {
  const d = db()
  const first = writeEvent(d, 'debug', { level: 'info', source: 'watcher', message: 'a' })
  writeEvent(d, 'debug', { level: 'error', source: 'promote', message: 'b' })
  writeEvent(d, 'debug', { level: 'warn', source: 'batch', message: 'c' })
  assert.deepEqual(eventSources(d), ['batch', 'promote', 'watcher'])
  assert.deepEqual(errorsSince(d, first!), { errors: 1, warnings: 1, latestId: first! + 2 })
  assert.deepEqual(errorsSince(d, first! + 2), { errors: 0, warnings: 0, latestId: first! + 2 })
  clearEvents(d)
  assert.equal(queryEvents(d, {}).events.length, 0)
})

test('pruning keeps the newest events within age and count limits', () => {
  const d = db()
  const day = 86_400_000
  const now = 100 * day
  writeEvent(d, 'debug', { level: 'info', source: 'x', message: 'old' }, now - 40 * day)
  for (let i = 0; i < 5; i++) writeEvent(d, 'debug', { level: 'info', source: 'x', message: `new ${i}` }, now - 5 + i)
  pruneEvents(d, { maxAgeDays: 30, maxRows: 3 }, now)
  assert.deepEqual(queryEvents(d, {}).events.map(e => e.message), ['new 4', 'new 3', 'new 2'])
})

test('log levels are validated', () => {
  assert.ok(isLogLevel('debug'))
  assert.ok(isLogLevel('error'))
  assert.ok(!isLogLevel('verbose'))
  assert.ok(!isLogLevel(undefined))
})
