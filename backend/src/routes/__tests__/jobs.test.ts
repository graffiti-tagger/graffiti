// The job routes: list, get and cancel.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { jobRoutes } from '../jobs.js'
import { startJob } from '../../jobs.js'
import { createApp } from '../../app.js'
import { setupEnv } from './routeHelpers.js'

const env = await setupEnv('jobs')
after(env.cleanup)

async function app() {
  const a = await createApp()
  await a.register(jobRoutes)
  return a
}

test('list, get and cancel jobs', async () => {
  const a = await app()
  let stopped = false
  const { job, done } = startJob({ kind: 'batch', label: 'Batch', paths: [] }, async h => {
    await new Promise<void>(r => h.signal.addEventListener('abort', () => r()))
    stopped = true
  })
  const list = await a.inject({ method: 'GET', url: '/api/jobs' })
  assert.equal(list.statusCode, 200)
  assert.ok(list.json().some((j: { id: string }) => j.id === job.id))
  const one = await a.inject({ method: 'GET', url: `/api/jobs/${job.id}` })
  assert.equal(one.json().kind, 'batch')
  assert.equal((await a.inject({ method: 'GET', url: '/api/jobs/nope' })).statusCode, 404)

  const cancel = await a.inject({ method: 'POST', url: `/api/jobs/${job.id}/cancel` })
  assert.equal(cancel.statusCode, 202)
  assert.ok(['cancelling', 'cancelled'].includes(cancel.json().status))
  await done
  assert.ok(stopped)
  assert.equal((await a.inject({ method: 'GET', url: `/api/jobs/${job.id}` })).json().status, 'cancelled')
  assert.equal((await a.inject({ method: 'POST', url: `/api/jobs/${job.id}/cancel` })).statusCode, 409)
  assert.equal((await a.inject({ method: 'POST', url: '/api/jobs/nope/cancel' })).statusCode, 404)
  await a.close()
})

test('a job id longer than 100 characters matches no route', async () => {
  // Fastify's maxParamLength (100) refuses it before the params schema
  const a = await app()
  assert.equal((await a.inject({ method: 'GET', url: `/api/jobs/${'x'.repeat(101)}` })).statusCode, 404)
  assert.equal((await a.inject({ method: 'POST', url: `/api/jobs/${'x'.repeat(101)}/cancel` })).statusCode, 404)
  await a.close()
})
