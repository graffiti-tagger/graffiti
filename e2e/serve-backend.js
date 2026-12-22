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

// Three plain albums (and Band 4 below, with art); one title long enough to be wider than a phone screen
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
// An album with art for the Artwork panel: a front cover in every track, a
// back cover described "Inlay" in two, a folder cover and a scan in Scans/
{
  const album = path.join(lib, 'Band 4', 'Artwork Album')
  const art = path.join(dir, 'art')
  fs.mkdirSync(path.join(album, 'Scans'), { recursive: true })
  fs.mkdirSync(art)
  const image = (name, colour, size) => {
    const file = path.join(art, name)
    execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', `color=${colour}:s=${size}`, '-frames:v', '1', file])
    return file
  }
  const front = image('front.png', 'red', '8x8')
  const back = image('back.png', 'blue', '16x8')
  for (let t = 1; t <= 3; t++) {
    const file = path.join(album, `0${t} Song ${t}.flac`)
    execFileSync('ffmpeg', [
      '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-c:a', 'flac',
      '-metadata', `title=Song ${t}`, '-metadata', 'artist=Band 4', '-metadata', 'album_artist=Band 4',
      '-metadata', 'album=Artwork Album', '-metadata', `track=${t}`, '-metadata', 'date=2004', '-metadata', 'genre=Punk', file,
    ])
    execFileSync('metaflac', [`--import-picture-from=3|image/png|||${front}`, file])
    if (t < 3) execFileSync('metaflac', [`--import-picture-from=4|image/png|Inlay||${back}`, file])
  }
  fs.copyFileSync(front, path.join(album, 'cover.png'))
  fs.copyFileSync(back, path.join(album, 'Scans', 'booklet 1.png'))
}
// An album without art for the embed job (art-embed-job.spec.js), which takes the art out again
{
  const album = path.join(lib, 'Band 5', 'Embed Album')
  fs.mkdirSync(album, { recursive: true })
  for (let t = 1; t <= 3; t++) {
    execFileSync('ffmpeg', [
      '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-c:a', 'flac',
      '-metadata', `title=Song ${t}`, '-metadata', 'artist=Band 5', '-metadata', 'album_artist=Band 5',
      '-metadata', 'album=Embed Album', '-metadata', `track=${t}`, '-metadata', 'date=2005', '-metadata', 'genre=Punk',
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
