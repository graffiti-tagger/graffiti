import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { RateLimiter } from '../rateLimiter.js'
import { CancelledError } from '../cancel.js'
import { CONCURRENCY } from '../pipeline/process.js'

const makeRateLimiter = (gap: number) => { const l = new RateLimiter(gap); return (signal?: AbortSignal) => l.acquire(signal) }

describe('RateLimiter', () => {
  test('first caller resolves immediately', async () => {
    const acquire = makeRateLimiter(50)
    const start = Date.now()
    await acquire()
    const elapsed = Date.now() - start
    // Should resolve in well under the gap period
    assert.ok(elapsed < 40, `Expected < 40ms, got ${elapsed}ms`)
  })

  test('second caller waits at least minGapMs', async () => {
    const GAP = 80
    const acquire = makeRateLimiter(GAP)
    await acquire()
    const start = Date.now()
    await acquire()
    const elapsed = Date.now() - start
    assert.ok(elapsed >= GAP - 10, `Expected >= ${GAP - 10}ms gap, got ${elapsed}ms`)
  })

  test('N concurrent callers are serialised with gaps between them', async () => {
    const GAP = 50
    const acquire = makeRateLimiter(GAP)
    const N = 4
    const times: number[] = []

    await Promise.all(
      Array.from({ length: N }, async () => {
        await acquire()
        times.push(Date.now())
      })
    )

    // Sort acquisition times and verify each gap is at least GAP - 10ms
    times.sort((a, b) => a - b)
    for (let i = 1; i < times.length; i++) {
      const gap = times[i] - times[i - 1]
      assert.ok(gap >= GAP - 10, `Gap between callers ${i - 1} and ${i} was ${gap}ms, expected >= ${GAP - 10}ms`)
    }
  })

  test('total time for N callers is approximately (N-1) * gap', async () => {
    const GAP = 40
    const N = 5
    const acquire = makeRateLimiter(GAP)
    const start = Date.now()
    await Promise.all(Array.from({ length: N }, () => acquire()))
    const elapsed = Date.now() - start
    const expectedMin = (N - 1) * GAP - 20
    assert.ok(elapsed >= expectedMin, `Expected >= ${expectedMin}ms for ${N} callers, got ${elapsed}ms`)
  })

  test('independent limiters do not affect each other', async () => {
    const limiter1 = makeRateLimiter(200)
    const limiter2 = makeRateLimiter(200)
    const start = Date.now()
    // Both first calls should resolve roughly simultaneously
    await Promise.all([limiter1(), limiter2()])
    const elapsed = Date.now() - start
    assert.ok(elapsed < 50, `Independent limiters should not block each other: ${elapsed}ms`)
  })
})

describe('RateLimiter pauses and cancels', () => {
  test('pauseFor holds back the next caller', async () => {
    const limiter = new RateLimiter(10)
    await limiter.acquire()
    limiter.pauseFor(80)
    const start = Date.now()
    await limiter.acquire()
    assert.ok(Date.now() - start >= 70, `waited ${Date.now() - start}ms`)
  })

  test('a cancel stops the wait', async () => {
    const limiter = new RateLimiter(60_000)
    await limiter.acquire()
    const ctrl = new AbortController()
    setTimeout(() => ctrl.abort(), 10)
    await assert.rejects(limiter.acquire(ctrl.signal), CancelledError)
  })
})

describe('CONCURRENCY', () => {
  test('is a positive integer', () => {
    assert.ok(Number.isInteger(CONCURRENCY))
    assert.ok(CONCURRENCY > 0)
  })

  test('is 5', () => {
    assert.equal(CONCURRENCY, 5)
  })
})
