// The folder browser.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fsRoutes } from '../fs.js'
import { setupEnv, routeApp, badRequest } from './routeHelpers.js'

const env = await setupEnv('fs')
after(env.cleanup)

test('lists folders first, hides dot files unless asked', async () => {
  await mkdir(join(env.library, 'Artist'))
  await writeFile(join(env.library, 'a.txt'), '')
  await writeFile(join(env.library, '.hidden'), '')
  const app = await routeApp(fsRoutes)
  const res = (await app.inject({ url: '/api/fs/ls' })).json()
  assert.equal(res.path, env.library)
  assert.deepEqual(res.entries.map((e: { name: string }) => e.name), ['Artist', 'a.txt'])
  const all = (await app.inject({ url: `/api/fs/ls?path=${encodeURIComponent(env.library)}&showHidden=true` })).json()
  assert.ok(all.entries.some((e: { name: string }) => e.name === '.hidden'))
  assert.equal((await app.inject({ url: `/api/fs/ls?path=${encodeURIComponent(join(env.dir, 'missing'))}` })).statusCode, 400)
})

test('refuses a showHidden that is not true or false, and repeated paths', async () => {
  const app = await routeApp(fsRoutes)
  assert.match(badRequest(await app.inject({ url: '/api/fs/ls?showHidden=yes' })), /showHidden/)
  assert.match(badRequest(await app.inject({ url: '/api/fs/ls?path=/a&path=/b' })), /path must be string/)
})
