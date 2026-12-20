import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, rm, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { downloadUrlToInbox } from '../inbox-ingest.js'

let dir: string
let server: http.Server
let base: string
before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'gt-dl-idle-'))
  server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'audio/flac' })
    if (req.url === '/stall.flac') { res.write(Buffer.alloc(10)); return } // then nothing
    // /slow.flac: a chunk every 50 ms for 1.5 s. Slow, but never idle for long.
    let n = 0
    const t = setInterval(() => {
      res.write(Buffer.alloc(10))
      if (++n === 30) { clearInterval(t); res.end() }
    }, 50)
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
after(async () => {
  server.closeAllConnections()
  await new Promise(r => server.close(r))
  await rm(dir, { recursive: true, force: true })
})

test('a download that stops sending data is aborted', async () => {
  const inbox = join(dir, 'stall')
  const started = Date.now()
  await assert.rejects(downloadUrlToInbox(`${base}/stall.flac`, inbox, () => {}, 300), /Download stalled: no data received for 0\.3s/)
  assert.ok(Date.now() - started < 3000)
  assert.deepEqual(await readdir(inbox), [])
})

test('a slow download that keeps sending data is not aborted', async () => {
  const inbox = join(dir, 'slow')
  // The download takes longer than the idle limit, but the limit is 20 times
  // the gap between chunks: server and client share this process, and a busy
  // machine that stalls it for longer than the limit would fire the idle timer
  // before the next chunk is read.
  const files = await downloadUrlToInbox(`${base}/slow.flac`, inbox, () => {}, 1000)
  assert.deepEqual(files, [join(inbox, 'slow.flac')])
})
