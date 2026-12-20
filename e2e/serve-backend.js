// Starts the real backend for the browser tests, on a small generated library.
// Needs ffmpeg, and flac (metaflac) for the scanner. Run from the repo root: node e2e/serve-backend.js
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'graffiti-e2e-'))
const lib = path.join(dir, 'library')

// Three albums; one title long enough to be wider than a phone screen
for (let a = 1; a <= 3; a++) {
  const album = path.join(lib, `Band ${a}`, `Album ${a}`)
  fs.mkdirSync(album, { recursive: true })
  for (let t = 1; t <= 6; t++) {
    const title = a === 1 && t === 1
      ? 'Hear Ryan, See Ryan, Say Nothing (Live at a Venue With a Very Long Name, Remastered Deluxe Edition)'
      : `Song ${t}`
    execFileSync('ffmpeg', [
      '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-c:a', 'flac',
      '-metadata', `title=${title}`, '-metadata', `artist=Band ${a}`, '-metadata', `album_artist=Band ${a}`,
      '-metadata', `album=Album ${a}`, '-metadata', `track=${t}`, '-metadata', `date=200${a}`, '-metadata', 'genre=Punk',
      path.join(album, `0${t} Song ${t}.flac`),
    ])
  }
}
for (const d of ['inbox', 'config', 'data']) fs.mkdirSync(path.join(dir, d))

const server = spawn('npx', ['tsx', 'src/server.ts'], {
  cwd: path.join(root, 'backend'),
  stdio: 'inherit',
  env: {
    ...process.env,
    PORT: process.env.E2E_API_PORT ?? '3990',
    GT_LIBRARY_PATH: lib,
    GT_INBOX_PATH: path.join(dir, 'inbox'),
    GT_CONFIG_DIR: path.join(dir, 'config'),
    GT_DATA_DIR: path.join(dir, 'data'),
  },
})
const stop = () => { server.kill(); fs.rmSync(dir, { recursive: true, force: true }) }
process.on('SIGTERM', () => { stop(); process.exit(0) })
process.on('SIGINT', () => { stop(); process.exit(0) })
server.on('exit', code => { fs.rmSync(dir, { recursive: true, force: true }); process.exit(code ?? 1) })
