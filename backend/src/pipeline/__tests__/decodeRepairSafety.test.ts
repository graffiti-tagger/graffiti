// The data-safety review of the decode repairs (PR #83): each finding as a
// test. Metadata a repair can't account for is never lost silently; tag
// blocks of other formats are kept byte for byte; the repair does exactly
// what its preview showed, or nothing; files it must not rewrite are refused.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmod, link, mkdir, mkdtemp, readFile, readdir, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { planRepair, repairFile, RepairRefused, type RepairMode } from '../decodeRepair.js'
import { readFlacLayout } from '../flacStructure.js'
import { BINS, execFileP } from '../../__tests__/helpers.js'
import { blockOffsets, damagedFlacFixtures, damagedFlacProblem, type DamagedFlac } from '../../__tests__/damagedFlac.js'

const bins = { flac: BINS.flac, ffmpeg: BINS.ffmpeg, metaflac: BINS.metaflac }
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex')

async function setup(t: { skip: (why: string) => void }): Promise<DamagedFlac | null> {
  const why = await damagedFlacProblem()
  if (why) { t.skip(why); return null }
  return damagedFlacFixtures()
}

/** A library holding these bytes as one file. */
async function library(data: Buffer, name = 'track.flac') {
  const root = await mkdtemp(join(tmpdir(), 'gt-repair-safety-'))
  const dir = join(root, 'Artist', 'Album')
  await mkdir(dir, { recursive: true })
  const file = join(dir, name)
  await writeFile(file, data)
  return { root, dir, file, holding: join(root, '.graffiti-duplicates') }
}

/** Previews, then repairs as previewed, keeping the original. */
async function previewAndRepair(file: string, mode: RepairMode, root: string, holding: string) {
  const plan = await planRepair(file, mode)
  assert.equal(plan.refused, null, `${file}: ${plan.refused}`)
  const result = await repairFile(file, mode, { bins, expect: { size: plan.size, mtime: plan.mtime, token: plan.token! }, keep: { root, holding } })
  return { plan, result }
}

const tags = async (file: string) => (await execFileP(BINS.metaflac, ['--export-tags-to=-', file])).stdout as string
const hasPicture = async (file: string) => /type: 6 \(PICTURE\)/.test((await execFileP(BINS.metaflac, ['--list', '--block-type=PICTURE', file])).stdout as string)
const flacTest = async (file: string) => ((await execFileP(BINS.flac, ['-t', '-s', file]).catch(e => e)).stderr as string)

/** The good fixture with one block's length field moved by delta. */
function withLength(good: Buffer, type: number, delta: number): Buffer {
  const b = Buffer.from(good)
  const blk = blockOffsets(b).find(x => x.type === type)!
  b.writeUIntBE(blk.length + delta, blk.at + 1, 3)
  return b
}

// --- HIGH 1: a broken metadata chain -------------------------------------------------

test('a block length off by a little: every tag and the picture are kept, or listed', async t => {
  const f = await setup(t); if (!f) return
  const good = await readFile(f.good)
  for (const [label, type, delta] of [['seek table +1', 3, 1], ['seek table -7', 3, -7], ['padding +3', 1, 3], ['padding -100', 1, -100]] as const) {
    const lib = await library(withLength(good, type, delta))
    const { plan, result } = await previewAndRepair(lib.file, 'lossless', lib.root, lib.holding)
    assert.match(await tags(lib.file), /TITLE=Meanest Man\nARTIST=Test Artist\nALBUM=Test Album/, label)
    assert.ok(await hasPicture(lib.file), `${label}: the picture`)
    assert.equal(await flacTest(lib.file), '', label)
    // Whatever was not kept is named
    const listed = new Set(plan.dropped.map(d => d.split(' ')[2]))
    const after = blockOffsets(await readFile(lib.file)).map(b => b.type)
    for (const b of blockOffsets(good)) {
      if (b.type !== 3 && b.type !== 1 && !after.includes(b.type)) assert.ok(listed.size > 0, `${label}: block ${b.type} lost unlisted`)
    }
    assert.deepEqual(result.dropped, plan.dropped, label)
    // Rebuilt metadata: the original is always kept
    assert.ok(result.heldAt, label)
  }
})

test('the last-block flag set too early: the blocks after it are kept', async t => {
  const f = await setup(t); if (!f) return
  const good = await readFile(f.good)
  for (const type of [3, 4]) {
    const b = Buffer.from(good)
    b[blockOffsets(b).find(x => x.type === type)!.at] |= 0x80
    const lib = await library(b)
    const { plan } = await previewAndRepair(lib.file, 'lossless', lib.root, lib.holding)
    assert.ok(plan.changes.some(c => /last-block flag/.test(c)), plan.changes.join(' | '))
    assert.deepEqual(plan.dropped, [])
    assert.match(await tags(lib.file), /ARTIST=Test Artist/, String(type))
    assert.ok(await hasPicture(lib.file), String(type))
  }
})

test('a block of a reserved type is kept as it is', async t => {
  const f = await setup(t); if (!f) return
  const b = Buffer.from(await readFile(f.noMd5))
  b[blockOffsets(b).find(x => x.type === 3)!.at] = 126
  const lib = await library(b)
  const { plan } = await previewAndRepair(lib.file, 'lossless', lib.root, lib.holding)
  assert.deepEqual(plan.dropped, [])
  const after = await readFile(lib.file)
  assert.deepEqual(blockOffsets(after).map(x => x.type), blockOffsets(b).map(x => x.type))
})

test('bytes in the metadata that no block accounts for: refused, nothing changed', async t => {
  const f = await setup(t); if (!f) return
  const b = Buffer.from(await readFile(f.good))
  // The seek table's header is garbage: no block type, a length past the file
  b.fill(0x7e, blockOffsets(b).find(x => x.type === 3)!.at, blockOffsets(b).find(x => x.type === 3)!.at + 4)
  const lib = await library(b)
  const plan = await planRepair(lib.file, 'lossless')
  assert.match(plan.refused ?? '', /cannot be accounted for/)
  assert.ok(readFlacLayout(b).metadataUnexplained.length > 0)
})

test('rebuilt metadata always keeps the original: a repair with no holding folder is refused', async t => {
  const f = await setup(t); if (!f) return
  const lib = await library(await readFile(f.badComment))
  const plan = await planRepair(lib.file, 'lossless')
  assert.equal(plan.originalKept, true)
  await assert.rejects(repairFile(lib.file, 'lossless', { bins, expect: { size: plan.size, mtime: plan.mtime, token: plan.token! }, keep: null }), /keeps the original/)
  // Only the MD5 to fill: the original need not be kept
  const md5 = await library(await readFile(f.noMd5))
  assert.equal((await planRepair(md5.file, 'lossless')).originalKept, false)
})

// --- HIGH 2: tag blocks are kept byte for byte -----------------------------------------

/** An ID3v2 tag with one TIT2 frame and some padding; options make its size field wrong. */
function id3v2(ver: number, padding: number, opts: { notSynchsafe?: boolean; declaredDelta?: number; footer?: boolean } = {}) {
  const frame = Buffer.concat([Buffer.from('TIT2'), Buffer.from([0, 0, 0, 9, 0, 0]), Buffer.from('\0ID3Title')])
  const body = Buffer.concat([frame, Buffer.alloc(padding)])
  const size = body.length + (opts.declaredDelta ?? 0)
  const h = Buffer.from([0x49, 0x44, 0x33, ver, 0, opts.footer ? 0x10 : 0, (size >> 21) & 0x7f, (size >> 14) & 0x7f, (size >> 7) & 0x7f, size & 0x7f])
  if (opts.notSynchsafe) h[9] |= 0x80
  const foot = opts.footer ? Buffer.from([0x33, 0x44, 0x49, ver, 0, 0x10, h[6], h[7], h[8], h[9]]) : Buffer.alloc(0)
  return Buffer.concat([h, body, foot])
}

test('front ID3v2 tags with a wrong size, stacked tags, an appended ID3v2.4: kept; no MD5 changes only the MD5', async t => {
  const f = await setup(t); if (!f) return
  const noMd5 = await readFile(f.noMd5)
  const good = await readFile(f.good)
  const cases: Array<[string, Buffer, Buffer]> = [
    ['non-synchsafe size', id3v2(3, 200, { notSynchsafe: true }), Buffer.alloc(0)],
    ['declared 20 bytes short', id3v2(3, 100, { declaredDelta: -20 }), Buffer.alloc(0)],
    ['two tags', Buffer.concat([id3v2(3, 10), id3v2(4, 10)]), Buffer.alloc(0)],
    ['ID3v2.4 with a footer, appended', Buffer.alloc(0), id3v2(4, 20, { footer: true })],
  ]
  for (const [label, front, back] of cases) {
    const before = Buffer.concat([front, noMd5, back])
    const lib = await library(before)
    const { plan } = await previewAndRepair(lib.file, 'lossless', lib.root, lib.holding)
    assert.deepEqual(plan.changes.filter(c => !/^Keep the audio frames/.test(c)), ['Store the MD5 of the audio, worked out from the decoded audio'], label)
    assert.ok(plan.kept.some(k => /ID3v2 tag/.test(k)), `${label}: ${plan.kept.join(' | ')}`)
    const after = await readFile(lib.file)
    // Only the 16 bytes of the MD5 differ
    assert.equal(after.length, before.length, label)
    const md5At = front.length + 26
    assert.equal(sha(Buffer.concat([after.subarray(0, md5At), after.subarray(md5At + 16)])), sha(Buffer.concat([before.subarray(0, md5At), before.subarray(md5At + 16)])), label)
    assert.equal(sha(after.subarray(md5At, md5At + 16)), sha(good.subarray(26, 42)), label)
  }
})

// --- MEDIUM 3: the repair does what the preview showed ---------------------------------

test('an ID3v1 tag whose bytes pass as the end of the last frame is still found and kept', async t => {
  const f = await setup(t); if (!f) return
  const noMd5 = await readFile(f.noMd5)
  const v1 = Buffer.alloc(128); v1.write('TAG'); v1.write('Precious V1 Title', 3); v1.write('Someone', 33)
  // Make the CRC-16 over the tag come out 0, as 1 tag in 65536 does by chance
  const T = new Uint16Array(256)
  for (let i = 0; i < 256; i++) { let c = i << 8; for (let k = 0; k < 8; k++) c = c & 0x8000 ? ((c << 1) ^ 0x8005) & 0xffff : (c << 1) & 0xffff; T[i] = c }
  let c = 0; for (let i = 0; i < 126; i++) c = ((c << 8) & 0xffff) ^ T[(c >> 8) ^ v1[i]]
  v1[126] = c >> 8; v1[127] = c & 0xff
  const lib = await library(Buffer.concat([noMd5, v1]))
  const layout = readFlacLayout(await readFile(lib.file))
  assert.equal(layout.audioEnd, noMd5.length)
  const { plan, result } = await previewAndRepair(lib.file, 'lossless', lib.root, lib.holding)
  assert.ok(plan.kept.some(k => /ID3v1 tag after the audio.*Precious V1 Title/.test(k)), plan.kept.join(' | '))
  assert.deepEqual({ changes: result.changes, dropped: result.dropped, kept: result.kept }, { changes: plan.changes, dropped: plan.dropped, kept: plan.kept })
  assert.equal(sha((await readFile(lib.file)).subarray(-128)), sha(v1))
})

// --- MEDIUM 4: a stale or refused preview ----------------------------------------------

test('a file edited since the preview with its size and time kept: refused by the preview token', async t => {
  const f = await setup(t); if (!f) return
  const good = await readFile(f.good)
  const lib = await library(Buffer.concat([good, Buffer.alloc(128)]))
  const plan = await planRepair(lib.file, 'lossless')
  assert.equal(plan.refused, null)
  const b = await readFile(lib.file)
  const v1 = Buffer.alloc(128); v1.write('TAG'); v1.write('Added later', 3); v1.copy(b, b.length - 128)
  const st = await stat(lib.file)
  await writeFile(lib.file, b)
  await utimes(lib.file, st.atime, st.mtime)
  await assert.rejects(repairFile(lib.file, 'lossless', { bins, expect: { size: plan.size, mtime: plan.mtime, token: plan.token! }, keep: null }), /changed since the preview/)
  assert.equal(sha(await readFile(lib.file)), sha(b))
})

test('a file the preview refused is never repaired, whatever token is sent', async t => {
  const f = await setup(t); if (!f) return
  const lib = await library(await readFile(f.truncated))
  const plan = await planRepair(lib.file, 'lossless')
  assert.ok(plan.refused)
  assert.equal(plan.token, null)
  const st = await stat(lib.file)
  await assert.rejects(repairFile(lib.file, 'lossless', { bins, expect: { size: st.size, mtime: Math.floor(st.mtimeMs / 1000), token: 'x'.repeat(64) }, keep: null }), RepairRefused)
})

// --- LOW --------------------------------------------------------------------------------

test('zero padding after the last frame is removed, not taken for part of it', async t => {
  const f = await setup(t); if (!f) return
  const good = await readFile(f.good)
  const lib = await library(Buffer.concat([good, Buffer.alloc(1000)]))
  const { plan } = await previewAndRepair(lib.file, 'lossless', lib.root, lib.holding)
  assert.ok(plan.changes.some(c => /Remove 1000 bytes of unrecognised data after the audio \(zeros\)/.test(c)), plan.changes.join(' | '))
  assert.equal(sha(await readFile(lib.file)), sha(good))
})

test('audio that runs past the length STREAMINFO gives is refused, not cut off as junk', async t => {
  const f = await setup(t); if (!f) return
  const b = Buffer.from(await readFile(f.good))
  b.writeUInt32BE(b.readUInt32BE(8 + 14) - 44100 * 2, 8 + 14)
  const lib = await library(b)
  for (const mode of ['lossless', 'salvage'] as const) assert.match((await planRepair(lib.file, mode)).refused ?? '', /runs past|longer than/, mode)
})

test('Ogg FLAC is refused for repair and salvage', async t => {
  const f = await setup(t); if (!f) return
  const root = await mkdtemp(join(tmpdir(), 'gt-repair-ogg-'))
  const ogg = join(root, 'ogg.flac')
  await execFileP(BINS.ffmpeg, ['-nostdin', '-v', 'error', '-y', '-i', f.good, '-map', '0:a', '-c:a', 'flac', '-f', 'ogg', ogg])
  for (const mode of ['lossless', 'salvage'] as const) assert.match((await planRepair(ogg, mode)).refused ?? '', /Ogg/, mode)
})

test('symbolic links, hard links and read-only files are refused, with the reason', async t => {
  const f = await setup(t); if (!f) return
  const junk = Buffer.concat([await readFile(f.good), Buffer.from('GARBAGE'.repeat(20))])
  // A symlink: refused by repairFile itself, even with a preview of its target
  const lib = await library(junk, 'real.flac')
  const linkPath = join(lib.dir, 'link.flac')
  await symlink(lib.file, linkPath)
  assert.match((await planRepair(linkPath, 'lossless')).refused ?? '', /symbolic link/)
  const target = await planRepair(lib.file, 'lossless')
  await assert.rejects(repairFile(linkPath, 'lossless', { bins, expect: { size: target.size, mtime: target.mtime, token: target.token! }, keep: null }), /symbolic link/)
  // A hard link: the other name would keep the old file
  const hard = await library(junk, 'h.flac')
  await link(hard.file, join(hard.dir, 'h2.flac'))
  assert.match((await planRepair(hard.file, 'lossless')).refused ?? '', /hard link/)
  // Read-only
  const ro = await library(junk, 'ro.flac')
  await chmod(ro.file, 0o444)
  assert.match((await planRepair(ro.file, 'lossless')).refused ?? '', /read-only/)
  for (const p of [lib.file, hard.file, ro.file]) assert.equal(sha(await readFile(p)), sha(junk))
  assert.deepEqual((await readdir(ro.dir)).sort(), ['ro.flac'])
})
