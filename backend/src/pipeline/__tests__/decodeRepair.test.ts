import { test } from 'node:test'
import assert from 'node:assert/strict'
import { copyFile, mkdtemp, readdir, readFile, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { planRepair, repairFile, RepairRefused, pcmHash, type RepairMode } from '../decodeRepair.js'
import { decodeFacts } from '../decodeCheck.js'
import { classifyDecode } from '../decodeErrors.js'
import { BINS, execFileP } from '../../__tests__/helpers.js'
import { damagedFlacFixtures, damagedFlacProblem, type DamagedFlac } from '../../__tests__/damagedFlac.js'

const bins = { flac: BINS.flac, ffmpeg: BINS.ffmpeg, metaflac: BINS.metaflac }
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex')

/** A library with one copy of a fixture in it, and its holding folder. */
async function library(src: string, name = 'track.flac') {
  const root = await mkdtemp(join(tmpdir(), 'gt-repair-lib-'))
  const file = join(root, 'Artist', 'Album', name)
  await execFileP('mkdir', ['-p', join(root, 'Artist', 'Album')])
  await copyFile(src, file)
  return { root, file, holding: join(root, '.graffiti-duplicates') }
}

async function setup(t: { skip: (why: string) => void }): Promise<DamagedFlac | null> {
  const why = await damagedFlacProblem()
  if (why) { t.skip(why); return null }
  return damagedFlacFixtures()
}

const stamp = async (file: string) => {
  const st = await stat(file)
  return { size: st.size, mtime: Math.floor(st.mtimeMs / 1000) }
}

async function repair(file: string, mode: RepairMode, root: string, holding: string, keepOriginal = true) {
  return repairFile(file, mode, { bins, expect: await stamp(file), keep: keepOriginal ? { root, holding } : null })
}

const flacTest = async (file: string) => {
  const { stderr } = await execFileP(BINS.flac, ['-t', '-s', file]).catch(e => e)
  return stderr as string
}

test('the damaged fixtures are classified from the decode, as the Health page shows them', async t => {
  const f = await setup(t); if (!f) return
  const cause = async (file: string) => classifyDecode(await decodeFacts(file, { ffmpeg: BINS.ffmpeg, flac: BINS.flac }), 'flac')
  // The decode keeps ffmpeg's error over flac's when both fail. Some ffmpeg
  // versions report junk after the audio and a damaged frame alike: then the
  // cause is "unreadable data", and Repair's preview tells which (below)
  const oneOf = async (file: string, causes: string[]) => { const c = await cause(file); assert.ok(causes.includes(c!), `${file}: ${c}`) }
  await oneOf(f.junkAfter, ['extra_data', 'lost_sync'])
  await oneOf(f.id3v1, ['extra_data', 'lost_sync'])
  await oneOf(f.bitFlip, ['corrupt_frames', 'lost_sync'])
  assert.equal(await cause(f.badComment), 'bad_metadata')
  assert.equal(await cause(f.truncated), 'truncated')
  assert.equal(await cause(f.badMd5), 'md5_mismatch')
  assert.equal(await cause(f.good), null)
})

test('lossless repairs: junk before and after, an ID3v1 tag, no MD5: back to the good file byte for byte', async t => {
  const f = await setup(t); if (!f) return
  const good = await readFile(f.good)
  for (const [src, change] of [
    [f.junkBefore, /Remove 300 bytes of junk before the stream/],
    [f.junkAfter, /Remove 350 bytes after the audio/],
    [f.id3v1, /ID3v1 tag/],
    [f.noMd5, /Store the MD5 of the audio/],
  ] as const) {
    const lib = await library(src)
    const before = await readFile(lib.file)
    const plan = await planRepair(lib.file, 'lossless')
    assert.equal(plan.refused, null, src)
    assert.ok(plan.changes.some(c => change.test(c)), `${src}: ${plan.changes.join(' | ')}`)
    const result = await repair(lib.file, 'lossless', lib.root, lib.holding)
    assert.equal(sha(await readFile(lib.file)), sha(good), src)
    assert.equal(result.proof.pcmBefore, result.proof.pcmAfter)
    // The original is kept in the holding folder, under its relative path
    assert.equal(result.heldAt, join(lib.holding, 'Artist', 'Album', 'track.flac'))
    assert.equal(sha(await readFile(result.heldAt!)), sha(before))
    assert.equal(await flacTest(lib.file), '')
  }
  const v1 = await planRepair((await library(f.id3v1)).file, 'lossless')
  assert.ok(v1.dropped.some(d => /ID3v1 tag.*Old Title.*Old Artist/.test(d)), v1.dropped.join(' | '))
})

test('lossless repairs: damaged metadata is rebuilt, the audio is unchanged', async t => {
  const f = await setup(t); if (!f) return
  const pcmGood = await pcmHash(f.good, BINS.ffmpeg)
  for (const src of [f.badComment, f.badBlockLength]) {
    const lib = await library(src)
    const plan = await planRepair(lib.file, 'lossless')
    assert.equal(plan.refused, null, src)
    const result = await repair(lib.file, 'lossless', lib.root, lib.holding, false)
    assert.equal(result.heldAt, null)
    assert.equal(await flacTest(lib.file), '', src)
    assert.equal(await pcmHash(lib.file, BINS.ffmpeg), pcmGood, src)
    const { stdout } = await execFileP(BINS.metaflac, ['--export-tags-to=-', lib.file])
    // Every comment is kept
    assert.match(stdout, /TITLE=Meanest Man\nARTIST=Test Artist\nALBUM=Test Album/, src)
    const { stdout: pics } = await execFileP(BINS.metaflac, ['--list', '--block-type=PICTURE', lib.file])
    assert.match(pics, /type: 6 \(PICTURE\)/, src)
  }
  const comment = await planRepair((await library(f.badComment)).file, 'lossless')
  assert.ok(comment.changes.some(c => /Rebuild the tag block .*3 comments kept/.test(c)), comment.changes.join(' | '))
  assert.deepEqual(comment.dropped, [])
})

test('damaged or missing audio is never repaired as lossless; the file is left alone', async t => {
  const f = await setup(t); if (!f) return
  for (const [src, why] of [[f.truncated, /missing/], [f.bitFlip, /damaged/]] as const) {
    const lib = await library(src)
    const before = sha(await readFile(lib.file))
    const plan = await planRepair(lib.file, 'lossless')
    assert.match(plan.refused!, why, src)
    assert.match(plan.refused!, /replace|re-rip/i)
    await assert.rejects(repair(lib.file, 'lossless', lib.root, lib.holding), RepairRefused)
    assert.equal(sha(await readFile(lib.file)), before)
    assert.deepEqual(await readdir(join(lib.root, 'Artist', 'Album')), ['track.flac'])
  }
  // A bad MD5 with every frame whole: nothing to repair here (it could hide damage)
  const md5 = await planRepair((await library(f.badMd5)).file, 'lossless')
  assert.ok(md5.refused)
  // Salvage on a file that only needs a lossless repair is refused too
  assert.match((await planRepair((await library(f.junkAfter)).file, 'salvage')).refused!, /Repair/)
})

test('salvage: a flipped bit costs one frame of silence; the rest is kept as it was', async t => {
  const f = await setup(t); if (!f) return
  const lib = await library(f.bitFlip)
  const before = sha(await readFile(lib.file))
  const plan = await planRepair(lib.file, 'salvage')
  assert.equal(plan.refused, null)
  assert.equal(plan.loss!.samples, 4096)
  assert.match(plan.loss!.text, /0\.09 s .*silence at 0:0\d/)
  // Salvage always keeps the original
  await assert.rejects(repair(lib.file, 'salvage', lib.root, lib.holding, false), /always keeps the original/)
  const result = await repair(lib.file, 'salvage', lib.root, lib.holding)
  assert.equal(sha(await readFile(result.heldAt!)), before)
  assert.equal(await flacTest(lib.file), '')
  // Every sample is the good file's, except the damaged frame: silence
  const raw = async (file: string) => (await execFileP(BINS.flac, ['-d', '-c', '-s', '--force-raw-format', '--endian=little', '--sign=signed', file], { encoding: 'buffer', maxBuffer: 64 << 20 })).stdout as Buffer
  const good = await raw(f.good)
  const out = await raw(lib.file)
  assert.equal(out.length, good.length)
  const differs: number[] = []
  for (let i = 0; i < good.length; i += 4) if (good.readUInt32LE(i) !== out.readUInt32LE(i)) differs.push(i / 4)
  assert.ok(differs.length > 0 && differs.length <= 4096)
  const span = Math.floor(differs[0] / 4096) * 4096
  assert.ok(differs.every(s => s >= span && s < span + 4096))
  for (let s = span; s < span + 4096; s++) assert.equal(out.readUInt32LE(s * 4), 0)
})

test('salvage: a file cut short keeps what is there, with the loss named', async t => {
  const f = await setup(t); if (!f) return
  const lib = await library(f.truncated)
  const plan = await planRepair(lib.file, 'salvage')
  assert.equal(plan.refused, null)
  assert.match(plan.loss!.text, /The last \d+(\.\d+)? s are missing/)
  await repair(lib.file, 'salvage', lib.root, lib.holding)
  assert.equal(await flacTest(lib.file), '')
  const { stdout } = await execFileP(BINS.metaflac, ['--show-total-samples', lib.file])
  assert.equal(Number(stdout), 882000 - plan.loss!.samples)
  // Tags and picture are kept
  assert.match((await execFileP(BINS.metaflac, ['--export-tags-to=-', lib.file])).stdout, /ARTIST=Test Artist/)
})

test('a file changed since the preview is refused and left alone', async t => {
  const f = await setup(t); if (!f) return
  const lib = await library(f.junkAfter)
  const expect = await stamp(lib.file)
  const data = await readFile(lib.file)
  await writeFile(lib.file, Buffer.concat([data, Buffer.from('more')]))
  await assert.rejects(repairFile(lib.file, 'lossless', { bins, expect, keep: { root: lib.root, holding: lib.holding } }), /changed since/)
  // Same size, other mtime
  const lib2 = await library(f.junkAfter)
  const expect2 = await stamp(lib2.file)
  await utimes(lib2.file, new Date(), new Date(Date.now() + 5000))
  await assert.rejects(repairFile(lib2.file, 'lossless', { bins, expect: expect2, keep: null }), /changed since/)
})
