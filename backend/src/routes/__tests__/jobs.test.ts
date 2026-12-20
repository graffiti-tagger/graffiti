// The job routes: list, get and cancel.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { jobRoutes } from '../jobs.js'
import { startJob } from '../../jobs.js'
import { createApp } from '../../app.js'
import { setupEnv } from './routeHelpers.js'
import http from 'node:http'
import type { AddressInfo } from 'node:net'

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

test('GET /api/jobs/:id/events returns the events after a seq, with the job', async () => {
  const a = await app()
  let release!: () => void
  const { job, done } = startJob({ kind: 'fix', label: 'Fix', paths: ['/lib/ev'] }, async h => {
    h.emit({ n: 1 }); h.emit({ n: 2 })
    await new Promise<void>(r => { release = r })
  })
  const all = (await a.inject({ url: `/api/jobs/${job.id}/events` })).json()
  assert.deepEqual(all.events, [{ seq: 1, event: { n: 1 } }, { seq: 2, event: { n: 2 } }])
  assert.equal(all.job.status, 'running')
  assert.deepEqual((await a.inject({ url: `/api/jobs/${job.id}/events?after=1` })).json().events, [{ seq: 2, event: { n: 2 } }])
  assert.equal((await a.inject({ url: '/api/jobs/nope/events' })).statusCode, 404)
  release()
  await done
  await a.close()
})

test('GET /api/jobs/stream: one stream with every job, then their changes and events', async () => {
  const a = await app()
  await a.listen({ port: 0, host: '127.0.0.1' })
  const { port } = a.server.address() as AddressInfo
  const messages: Array<{ type: string; [k: string]: unknown }> = []
  let buf = ''
  const req = http.get(`http://127.0.0.1:${port}/api/jobs/stream`)
  const res = await new Promise<http.IncomingMessage>(r => req.on('response', r))
  assert.equal(res.statusCode, 200)
  assert.match(String(res.headers['content-type']), /text\/event-stream/)
  res.setEncoding('utf8')
  res.on('data', (chunk: string) => {
    buf += chunk
    const blocks = buf.split('\n\n')
    buf = blocks.pop() ?? ''
    for (const b of blocks) {
      const line = b.split('\n').find(l => l.startsWith('data: '))
      if (line) messages.push(JSON.parse(line.slice(6)))
    }
  })
  const until = async (cond: () => boolean) => {
    const end = Date.now() + 3000
    while (!cond()) { if (Date.now() > end) throw new Error('timed out'); await new Promise(r => setTimeout(r, 10)) }
  }
  await until(() => messages.some(m => m.type === 'jobs'))
  const { job, done } = startJob({ kind: 'replaygain', label: 'RG', paths: ['/lib/stream'] }, async h => { h.emit({ hi: true }) })
  await done
  await until(() => messages.some(m => m.type === 'job' && (m.job as { id: string; status: string }).id === job.id && (m.job as { status: string }).status === 'done'))
  assert.ok(messages.some(m => m.type === 'event' && m.jobId === job.id && m.seq === 1))
  req.destroy()
  await a.close()
})
