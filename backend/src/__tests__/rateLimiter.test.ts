import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { RateLimiter, type Clock } from '../rateLimiter.js'
import { CancelledError } from '../cancel.js'
import { CONCURRENCY } from '../pipeline/process.js'

/**
 * A clock that records each wait and returns at once. Time stands still, so the
 * waits show the limiter's schedule exactly, however busy the machine is.
 */
function fakeClock(): Clock & { sleeps: number[] } {
  const sleeps: number[] = []
  return {
    sleeps,
    now: () => 0,
    sleep: async (ms, signal) => {
      if (signal?.aborted) throw new CancelledError()
      sleeps.push(ms)
    },
  }
}

describe('RateLimiter', () => {
  test('first caller does not wait', async () => {
    const clock = fakeClock()
    await new RateLimiter(50, clock).acquire()
    assert.deepEqual(clock.sleeps, [])
  })

  test('second caller waits minGapMs', async () => {
    const clock = fakeClock()
    const limiter = new RateLimiter(80, clock)
    await limiter.acquire()
    await limiter.acquire()
    assert.deepEqual(clock.sleeps, [80])
  })

  test('N concurrent callers are serialised with gaps between them', async () => {
    const clock = fakeClock()
    const limiter = new RateLimiter(40, clock)
    await Promise.all(Array.from({ length: 5 }, () => limiter.acquire()))
    // Each waits one gap more than the one before: starts at 0, 40, 80, 120, 160
    assert.deepEqual(clock.sleeps, [40, 80, 120, 160])
  })

  test('independent limiters do not affect each other', async () => {
    const clock = fakeClock()
    await Promise.all([new RateLimiter(200, clock).acquire(), new RateLimiter(200, clock).acquire()])
    assert.deepEqual(clock.sleeps, [])
  })

  test('on the real clock, the second caller waits at least minGapMs', async () => {
    // A lower bound only: a busy machine makes the wait longer, never shorter.
    const limiter = new RateLimiter(80)
    await limiter.acquire()
    const start = Date.now()
    await limiter.acquire()
    assert.ok(Date.now() - start >= 70, `waited ${Date.now() - start}ms`)
  })
})

describe('RateLimiter pauses and cancels', () => {
  test('pauseFor holds back the next caller', async () => {
    const clock = fakeClock()
    const limiter = new RateLimiter(10, clock)
    await limiter.acquire()
    limiter.pauseFor(80)
    await limiter.acquire()
    assert.deepEqual(clock.sleeps, [80])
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
