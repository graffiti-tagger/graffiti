import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, mkdir, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { downloadUrlToInbox, safeFileName, type IngestEvent } from '../inbox-ingest.js'

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void

async function serve(t: { after: (fn: () => Promise<void>) => void }, handler: Handler): Promise<string> {
  const server = http.createServer(handler)
  await new Promise<void>(ok => server.listen(0, '127.0.0.1', ok))
  t.after(() => new Promise<void>(ok => server.close(() => ok())))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

async function dirs(t: { after: (fn: () => Promise<void>) => void }) {
  const dir = await mkdtemp(join(tmpdir(), 'gt-ingest-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const inbox = join(dir, 'library', 'inbox')
  await mkdir(inbox, { recursive: true })
  return { dir, inbox }
}

const events: IngestEvent[] = []
const emit = (e: IngestEvent) => { events.push(e) }

test('safeFileName keeps only a plain file name', () => {
  assert.equal(safeFileName('track.mp3'), 'track.mp3')
  assert.equal(safeFileName('../../x.mp3'), 'x.mp3')
  assert.equal(safeFileName('..\\..\\x.mp3'), 'x.mp3')
  assert.equal(safeFileName('/etc/x.mp3'), 'x.mp3')
  assert.equal(safeFileName('  Artist - Song.flac  '), 'Artist - Song.flac')
  for (const bad of ['', '.', '..', '../..', '/', 'a/..', 'x\0.mp3', '   ']) assert.equal(safeFileName(bad), null, JSON.stringify(bad))
})

test('a Content-Disposition file name cannot escape the inbox', async t => {
  const { dir, inbox } = await dirs(t)
  const base = await serve(t, (_req, res) => {
    res.writeHead(200, { 'Content-Disposition': 'attachment; filename="..%2F..%2Fescape.mp3"', 'Content-Type': 'audio/mpeg' })
    res.end('fake mp3 data')
  })
  const files = await downloadUrlToInbox(`${base}/download`, inbox, emit)
  assert.deepEqual(files, [join(inbox, 'escape.mp3')])
  assert.deepEqual(await readdir(join(dir, 'library')), ['inbox'])
  assert.deepEqual(await readdir(dir), ['library'])
})

test('a URL file name cannot escape the inbox', async t => {
  const { dir, inbox } = await dirs(t)
  const base = await serve(t, (_req, res) => { res.writeHead(200); res.end('fake mp3 data') })
  const files = await downloadUrlToInbox(`${base}/..%2F..%2Fx.mp3`, inbox, emit)
  assert.deepEqual(files, [join(inbox, 'x.mp3')])
  assert.deepEqual(await readdir(dir), ['library'])
})

test('a dot-only file name falls back and is refused as an unknown type', async t => {
  const { inbox } = await dirs(t)
  const base = await serve(t, (_req, res) => {
    res.writeHead(200, { 'Content-Disposition': 'attachment; filename=".."' })
    res.end('data')
  })
  await assert.rejects(downloadUrlToInbox(`${base}/%2E%2E`, inbox, emit), /not supported/)
  assert.deepEqual(await readdir(inbox), [])
})

test('only http and https URLs are downloaded', async t => {
  const { inbox } = await dirs(t)
  for (const url of ['file:///etc/passwd', 'data:audio/mpeg;base64,AAAA', 'ftp://example.com/a.mp3', 'not a url']) {
    await assert.rejects(downloadUrlToInbox(url, inbox, emit), /http/, url)
  }
})

test('downloads over the size limit are refused and leave nothing behind', async t => {
  const { inbox } = await dirs(t)
  const big = Buffer.alloc(64 * 1024, 1)
  const base = await serve(t, (req, res) => {
    if (req.url === '/declared.mp3') {
      res.writeHead(200, { 'Content-Length': String(big.length) })
      res.end(big)
    } else {
      res.writeHead(200) // chunked, no Content-Length
      res.write(big); res.end(big)
    }
  })
  await assert.rejects(downloadUrlToInbox(`${base}/declared.mp3`, inbox, emit, undefined, { maxBytes: 1024 }), /too large/)
  await assert.rejects(downloadUrlToInbox(`${base}/chunked.mp3`, inbox, emit, undefined, { maxBytes: 1024 }), /too large/)
  assert.deepEqual(await readdir(inbox), [])
})

test('a normal download lands in the inbox with progress events', async t => {
  const { inbox } = await dirs(t)
  const base = await serve(t, (_req, res) => { res.writeHead(200, { 'Content-Length': '4' }); res.end('abcd') })
  const seen: IngestEvent[] = []
  const files = await downloadUrlToInbox(`${base}/Song%20Name.flac`, inbox, e => { seen.push(e) })
  assert.deepEqual(files, [join(inbox, 'Song Name.flac')])
  assert.ok(seen.some(e => e.phase === 'downloading' && e.downloaded === 4 && e.total === 4))
  assert.deepEqual(seen.at(-1), { phase: 'done', files })
})
