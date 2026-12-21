import { test, mock } from 'node:test'
import fsp from 'node:fs/promises'
import assert from 'node:assert/strict'
import { copyFile, mkdtemp, readdir, readFile, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { planRepair, repairFile, RepairRefused, RepairNotSwapped, pcmHash, type RepairMode } from '../decodeRepair.js'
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

/** Previews, then repairs as previewed (its size, mtime and token). A refused preview gets a token that matches nothing. */
async function repair(file: string, mode: RepairMode, root: string, holding: string, keepOriginal = true) {
  const plan = await planRepair(file, mode)
  return repairFile(file, mode, { bins, expect: { size: plan.size, mtime: plan.mtime, token: plan.token ?? '' }, keep: keepOriginal ? { root, holding } : null })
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
  // A real ID3v1 tag after the audio is not sent to the decoders: it
  // decodes cleanly (the tag format check is where it shows)
  assert.equal(await cause(f.id3v1), null)
  await oneOf(f.bitFlip, ['corrupt_frames', 'lost_sync'])
  assert.equal(await cause(f.badComment), 'bad_metadata')
  assert.equal(await cause(f.truncated), 'truncated')
  assert.equal(await cause(f.badMd5), 'md5_mismatch')
  assert.equal(await cause(f.good), null)
})

test('lossless repairs: zeros after the audio, no MD5: back to the good file byte for byte', async t => {
  const f = await setup(t); if (!f) return
  const good = await readFile(f.good)
  // Bytes before the stream that are no ID3v2 tag, and non-zero bytes after the audio, are never removed
  for (const [src, why] of [[f.junkBefore, /before the stream/], [f.junkAfter, /after the audio/]] as const) {
    const lib = await library(src)
    assert.match((await planRepair(lib.file, 'lossless')).refused ?? '', why, src)
  }
  for (const [src, change] of [
    [f.zerosAfter, /Remove 350 zero bytes after the audio/],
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
})

test('tag blocks of other formats are tag data: Repair keeps them byte for byte and removes only unrecognised bytes', async t => {
  const f = await setup(t); if (!f) return
  const good = await readFile(f.good)
  // Only tags around the audio: nothing for Repair to do; Convert tag formats… is the fix
  for (const src of [f.id3v1, f.apev2, f.id3v2Stacked]) {
    const lib = await library(src)
    const before = sha(await readFile(lib.file))
    const plan = await planRepair(lib.file, 'lossless')
    assert.match(plan.refused ?? '', /Convert tag formats…/, src)
    await assert.rejects(repair(lib.file, 'lossless', lib.root, lib.holding), RepairRefused)
    assert.equal(sha(await readFile(lib.file)), before, src)
    assert.deepEqual(await readdir(join(lib.root, 'Artist', 'Album')), ['track.flac'])
  }
  // Junk, then an APEv2 and an ID3v1 tag: refused, the junk may be tag data too
  const junk = await library(f.junkAndTags)
  assert.match((await planRepair(junk.file, 'lossless')).refused ?? '', /after the audio/)
  // Zeros, then an APEv2 and an ID3v1 tag: the zeros go, the tags stay exactly as they were
  const lib = await library(f.zerosAndTags)
  const plan = await planRepair(lib.file, 'lossless')
  assert.equal(plan.refused, null)
  assert.ok(plan.changes.some(c => /Remove 350 zero bytes after the audio/.test(c)), plan.changes.join(' | '))
  assert.ok(plan.kept.some(k => /APEv2 tag after the audio/.test(k)), plan.kept.join(' | '))
  assert.ok(plan.kept.some(k => /ID3v1 tag after the audio.*Old Title.*Old Artist/.test(k)), plan.kept.join(' | '))
  assert.ok(plan.kept.every(k => /Convert tag formats…/.test(k)))
  assert.deepEqual(plan.dropped, [])
  const result = await repair(lib.file, 'lossless', lib.root, lib.holding)
  assert.equal(sha(await readFile(lib.file)), sha(Buffer.concat([good, f.tags.apev2, f.tags.id3v1])))
  assert.deepEqual(result.kept, plan.kept)
  // An ID3v2 tag in front, junk after it: all of it stays (it may be the tag's own data), so nothing to repair
  const front = await library(f.id3v2Junk)
  const frontPlan = await planRepair(front.file, 'lossless')
  assert.match(frontPlan.refused ?? '', /ID3v2 before the stream.*Convert tag formats…/)
  // Salvage keeps a tag after the audio of a file cut short
  const cut = await library(f.truncatedId3v1)
  const cutPlan = await planRepair(cut.file, 'salvage')
  assert.equal(cutPlan.refused, null)
  assert.ok(cutPlan.kept.some(k => /ID3v1 tag after the audio/.test(k)), cutPlan.kept.join(' | '))
  await repair(cut.file, 'salvage', cut.root, cut.holding)
  const salvaged = await readFile(cut.file)
  assert.equal(sha(salvaged.subarray(-128)), sha(f.tags.id3v1))
  // The stream before the tag is whole
  const bare = join(cut.root, 'bare.flac')
  await writeFile(bare, salvaged.subarray(0, -128))
  assert.equal(await flacTest(bare), '')
})

test('a swap that fails after the original was copied to the holding folder says where the copy is', async t => {
  const f = await setup(t); if (!f) return
  const lib = await library(f.zerosAfter)
  const before = sha(await readFile(lib.file))
  const held = join(lib.holding, 'Artist', 'Album', 'track.flac')
  const rename = mock.method(fsp, 'rename', async () => { throw Object.assign(new Error('EXDEV: cross-device link not permitted'), { code: 'EXDEV' }) })
  let err: unknown
  try {
    err = await repair(lib.file, 'lossless', lib.root, lib.holding).then(() => null, e => e)
  } finally {
    rename.mock.restore()
  }
  assert.ok(err instanceof RepairNotSwapped, String(err))
  assert.equal(err.heldAt, held)
  assert.ok(err.message.includes(held), err.message)
  assert.match(err.message, /EXDEV/)
  // The file is as it was, the copy is whole, no work file is left
  assert.equal(sha(await readFile(lib.file)), before)
  assert.equal(sha(await readFile(held)), before)
  assert.deepEqual(await readdir(join(lib.root, 'Artist', 'Album')), ['track.flac'])
})

test('lossless repairs: a wrong length field is corrected, every block kept byte for byte; a damaged tag block is refused', async t => {
  const f = await setup(t); if (!f) return
  const pcmGood = await pcmHash(f.good, BINS.ffmpeg)
  const lib = await library(f.badBlockLength)
  const plan = await planRepair(lib.file, 'lossless')
  assert.equal(plan.refused, null)
  assert.ok(plan.changes.some(c => /Correct the length field of the VORBIS_COMMENT block/.test(c)), plan.changes.join(' | '))
  assert.deepEqual(plan.dropped, [])
  // Rebuilt metadata always keeps the original
  await assert.rejects(repair(lib.file, 'lossless', lib.root, lib.holding, false), /keeps the original/)
  const result = await repair(lib.file, 'lossless', lib.root, lib.holding)
  assert.ok(result.heldAt)
  assert.equal(await flacTest(lib.file), '')
  assert.equal(await pcmHash(lib.file, BINS.ffmpeg), pcmGood)
  // The good file's metadata, byte for byte
  const good = await readFile(f.good)
  const out = await readFile(lib.file)
  assert.equal(sha(out), sha(good))
  // A comment block that does not parse is never rebuilt: refused, the file left alone
  const bad = await library(f.badComment)
  const before = sha(await readFile(bad.file))
  assert.match((await planRepair(bad.file, 'lossless')).refused ?? '', /VORBIS_COMMENT block is damaged/)
  assert.equal(sha(await readFile(bad.file)), before)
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
  const lib = await library(f.zerosAfter)
  const plan = await planRepair(lib.file, 'lossless')
  assert.equal(plan.refused, null)
  const expect = { size: plan.size, mtime: plan.mtime, token: plan.token! }
  const data = await readFile(lib.file)
  await writeFile(lib.file, Buffer.concat([data, Buffer.from('more')]))
  await assert.rejects(repairFile(lib.file, 'lossless', { bins, expect, keep: { root: lib.root, holding: lib.holding } }), /changed since/)
  // Same size, other mtime
  const lib2 = await library(f.zerosAfter)
  const plan2 = await planRepair(lib2.file, 'lossless')
  await utimes(lib2.file, new Date(), new Date(Date.now() + 5000))
  await assert.rejects(repairFile(lib2.file, 'lossless', { bins, expect: { size: plan2.size, mtime: plan2.mtime, token: plan2.token! }, keep: null }), /changed since/)
})
