// The second data-safety review of the decode repairs (PR #83): strict, not
// clever. Each case is a file built to make a repair lose data. The repair
// must either refuse it or keep every tag, comment and picture; most of
// these must be refused outright.
import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import fsp, { chmod, mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { copyToHolding, planRepair, repairFile, type RepairPlan } from '../decodeRepair.js'
import { BINS, execFileP } from '../../__tests__/helpers.js'
import { readFlacLayout } from '../flacStructure.js'
import { blockOffsets, damagedFlacFixtures, damagedFlacProblem, type DamagedFlac } from '../../__tests__/damagedFlac.js'

const bins = { flac: BINS.flac, ffmpeg: BINS.ffmpeg, metaflac: BINS.metaflac }
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex')

async function setup(t: { skip: (why: string) => void }): Promise<DamagedFlac | null> {
  const why = await damagedFlacProblem()
  if (why) { t.skip(why); return null }
  return damagedFlacFixtures()
}

async function library(data: Buffer) {
  const root = await mkdtemp(join(tmpdir(), 'gt-repair-strict-'))
  const dir = join(root, 'Artist', 'Album')
  await mkdir(dir, { recursive: true })
  const file = join(dir, 'track.flac')
  await writeFile(file, data)
  return { root, dir, file, holding: join(root, '.graffiti-duplicates') }
}

/** Previews and, unless refused, repairs as previewed. out: the file after, or null when refused. */
async function attempt(data: Buffer, ffmpeg = BINS.ffmpeg, mode: 'lossless' | 'salvage' = 'lossless'): Promise<{ plan: RepairPlan; out: Buffer | null; file: string; refusedAtRepair?: string }> {
  const lib = await library(data)
  const plan = await planRepair(lib.file, mode)
  if (plan.refused) {
    assert.equal(sha(await readFile(lib.file)), sha(data), 'a refused preview changes nothing')
    return { plan, out: null, file: lib.file }
  }
  try {
    await repairFile(lib.file, mode, { bins: { ...bins, ffmpeg }, expect: { size: plan.size, mtime: plan.mtime, token: plan.token! }, keep: { root: lib.root, holding: lib.holding } })
  } catch (err) {
    return { plan, out: null, file: lib.file, refusedAtRepair: (err as Error).message }
  }
  return { plan, out: await readFile(lib.file), file: lib.file }
}

const comments = async (file: string) => ((await execFileP(BINS.metaflac, ['--export-tags-to=-', file])).stdout as string).trim().split('\n')
const blockTypes = (buf: Buffer) => blockOffsets(buf.subarray(buf.indexOf('fLaC'))).map(b => b.type)

/** A FLAC file from the good fixture's parts: fLaC, its STREAMINFO, these raw bytes (headers and bodies), its audio. */
function parts(good: Buffer) {
  const bl = blockOffsets(good)
  const last = bl[bl.length - 1]
  const audio = good.subarray(last.at + 4 + last.length)
  const body = (t: number) => { const b = bl.find(x => x.type === t)!; return good.subarray(b.at + 4, b.at + 4 + b.length) }
  const hdr = (type: number, len: number, isLast = false) => { const h = Buffer.alloc(4); h[0] = (isLast ? 0x80 : 0) | type; h.writeUIntBE(len, 1, 3); return h }
  const build = (raw: Buffer[], si = body(0)) => Buffer.concat([Buffer.from('fLaC'), hdr(0, 34), si, ...raw, audio])
  return { audio, body, hdr, build }
}

const v1Tag = (title: string) => { const v = Buffer.alloc(128); v.write('TAG'); v.write(title, 3); return v }

/** An ID3v2 tag; plain: its sizes written as plain numbers, as some taggers do. */
function id3(ver: number, frames: Array<[string, string]>, sizes: 'sync' | 'plain', padding = 0): Buffer {
  const fr = frames.map(([id, text]) => {
    const data = Buffer.concat([Buffer.from([3]), Buffer.from(text, 'utf8')])
    const h = Buffer.alloc(10); h.write(id, 0, 'latin1'); h.writeUInt32BE(data.length, 4)
    return Buffer.concat([h, data])
  })
  const body = Buffer.concat([...fr, Buffer.alloc(padding)])
  const h = Buffer.alloc(10); h.write('ID3', 0, 'latin1'); h[3] = ver
  const n = body.length
  if (sizes === 'sync') { h[6] = (n >> 21) & 0x7f; h[7] = (n >> 14) & 0x7f; h[8] = (n >> 7) & 0x7f; h[9] = n & 0x7f } else h.writeUInt32BE(n, 6)
  return Buffer.concat([h, body])
}

// --- 1. Tag data around the stream -----------------------------------------------------

test('front: every byte from the first ID3 to fLaC is kept as it is, whatever its sizes say', async t => {
  const f = await setup(t); if (!f) return
  const noMd5 = await readFile(f.noMd5)
  const long = 'L'.repeat(300)
  for (const [label, front] of [
    ['ID3v2.4, plain frame and header sizes', id3(4, [['TIT2', 'Front Title'], ['COMM', long], ['TPE1', 'Front Artist']], 'plain')],
    ['ID3v2.4, plain frame sizes', id3(4, [['TIT2', 'Front Title'], ['COMM', long], ['TPE1', 'Front Artist']], 'sync')],
    ['an ID3v2 tag, then junk', Buffer.concat([id3(3, [['TPE1', 'Front Artist']], 'sync'), Buffer.from('JUNK'.repeat(25))])],
  ] as const) {
    const r = await attempt(Buffer.concat([front, noMd5]))
    assert.equal(r.plan.refused, null, label)
    assert.ok(r.out, `${label}: ${r.refusedAtRepair}`)
    assert.equal(sha(r.out!.subarray(0, front.length)), sha(front), label)
    assert.equal(r.out!.length, front.length + noMd5.length, label)
  }
  // Non-zero bytes before the stream that are no tag: may be tag data of a kind not known here
  const junk = await attempt(Buffer.concat([Buffer.from('GARBAGE'.repeat(10)), noMd5]))
  assert.match(junk.plan.refused ?? '', /before the stream/)
})

test('after the audio: only zeros are removed; anything else that is not a flush tag block is refused', async t => {
  const f = await setup(t); if (!f) return
  const good = await readFile(f.good)
  const tag = id3(3, [['TIT2', 'Tail Title'], ['TPE1', 'Tail Artist']], 'sync')
  const plainSize = id3(3, [['TIT2', 'Tail Title'], ['COMM', 'L'.repeat(300)], ['TPE1', 'Tail Artist']], 'plain')
  const short = Buffer.from(tag); short[9] -= 20
  const apeItem = Buffer.concat([Buffer.from([10, 0, 0, 0, 0, 0, 0, 0]), Buffer.from('Title\0'), Buffer.from('APE Title!')])
  const apeFooter = Buffer.alloc(32); apeFooter.write('APETAGEX'); apeFooter.writeUInt32LE(2000, 8); apeFooter.writeUInt32LE(apeItem.length + 32, 12); apeFooter.writeUInt32LE(1, 16)
  for (const [label, after] of [
    ['an appended ID3v2.3 tag with a plain header size', plainSize],
    ['an appended ID3v2.3 tag whose size is 20 short', short],
    ['30000 zeros, then an ID3v2.3 tag', Buffer.concat([Buffer.alloc(30000), tag])],
    ['64 zeros, then an ID3v2.3 tag', Buffer.concat([Buffer.alloc(64), tag])],
    ['junk, an ID3v2.3 tag, then ID3v1', Buffer.concat([Buffer.alloc(100, 0x55), tag, v1Tag('V1 Title')])],
    ['APEv2 without a header, then junk', Buffer.concat([apeItem, apeFooter, Buffer.alloc(16, 0x33)])],
    ['junk that is no tag', Buffer.from('GARBAGE'.repeat(50))],
  ] as const) {
    const r = await attempt(Buffer.concat([good, after]))
    assert.ok(r.plan.refused, `${label}: ${r.plan.changes.join(' | ')}`)
    assert.match(r.plan.refused!, /after the audio/, label)
  }
  // Zeros alone are removed
  for (const n of [64, 30000]) {
    const r = await attempt(Buffer.concat([good, Buffer.alloc(n)]))
    assert.ok(r.out, `${n} zeros: ${r.plan.refused ?? r.refusedAtRepair}`)
    assert.equal(sha(r.out!), sha(good), `${n} zeros`)
  }
})

test('another FLAC stream after the audio is never removed', async t => {
  const f = await setup(t); if (!f) return
  const good = await readFile(f.good)
  const other = (await readFile(f.good)).subarray(0, 60000)
  for (const data of [Buffer.concat([good, other]), Buffer.concat([await readFile(f.badComment), other])]) {
    const r = await attempt(data)
    assert.ok(r.plan.refused, r.plan.changes.join(' | '))
  }
})

// --- 2. Metadata read again ------------------------------------------------------------

test('damaged metadata that recovery cannot fully name is refused; nothing is absorbed, invented or doubled', async t => {
  const f = await setup(t); if (!f) return
  const good = await readFile(f.good)
  const { body, hdr, build } = parts(good)
  const st = body(3), vc = body(4), pic = body(6), pad = Buffer.alloc(200)
  const appBody = Buffer.concat([Buffer.from('TEST'), Buffer.alloc(40, 0x41)])
  const vcBad = Buffer.from(vc); vcBad.writeUInt32LE(vcBad.readUInt32LE(0) + 3, 0)
  const cue = Buffer.alloc(500, 0x20)
  const cases: Array<[string, Buffer]> = [
    ['an APPLICATION block 10 bytes short, then a comment block with a damaged vendor length',
      build([hdr(3, st.length), st, hdr(2, appBody.length - 10), appBody, hdr(4, vc.length), vcBad, hdr(6, pic.length), pic, hdr(1, pad.length, true), pad])],
    ['a CUESHEET 30 bytes short (and not a cue sheet)',
      build([hdr(3, st.length), st, hdr(5, cue.length - 30), cue, hdr(4, vc.length), vcBad, hdr(6, pic.length), pic, hdr(1, pad.length, true), pad])],
    ['a comment block 10 short next to a picture 7 long',
      build([hdr(3, st.length), st, hdr(4, vc.length - 10), vc, hdr(6, pic.length + 7), pic, hdr(1, pad.length, true), pad])],
    ['12 bytes starting 0x04 between the comments and the picture',
      build([hdr(3, st.length), st, hdr(4, vc.length), vc, Buffer.from([0x04, 0, 0, 2, 1, 2, 3, 4, 5, 6, 7, 8]), hdr(6, pic.length), pic, hdr(1, pad.length, true), pad])],
    ['a comment block whose type reads PADDING, next to a damaged seek table',
      build([hdr(3, st.length + 1), Buffer.concat([st, Buffer.alloc(1)]), hdr(1, vc.length), vc, hdr(6, pic.length), pic, hdr(1, pad.length, true), pad])],
  ]
  for (const [label, data] of cases) {
    const r = await attempt(data)
    assert.ok(r.plan.refused || r.refusedAtRepair, `${label}: ${r.plan.changes.join(' | ')}`)
  }
})

test('a comment block whose last value ends in bytes that read as an empty PADDING block: its length is fixed, every comment kept', async t => {
  const f = await setup(t); if (!f) return
  const good = await readFile(f.good)
  const { body, hdr, build } = parts(good)
  const st = body(3), pic = body(6), pad = Buffer.alloc(200)
  const tail = Buffer.concat([Buffer.from('LYRICS=' + 'la '.repeat(10)), Buffer.from([0x01, 0x00, 0x00, 0x00])])
  const field = (b: Buffer) => { const n = Buffer.alloc(4); n.writeUInt32LE(b.length); return Buffer.concat([n, b]) }
  const count = Buffer.alloc(4); count.writeUInt32LE(2)
  const vc = Buffer.concat([field(Buffer.from('ref')), count, field(Buffer.from('TITLE=Keep Me')), field(tail)])
  const r = await attempt(build([hdr(3, st.length), st, hdr(4, vc.length + 50), vc, hdr(6, pic.length), pic, hdr(1, pad.length, true), pad]))
  if (!r.out) return // refusing is safe too
  assert.deepEqual((await comments(r.file)).slice(0, 1), ['TITLE=Keep Me'])
  assert.equal(blockTypes(r.out).filter(x => x === 4).length, 1)
  assert.equal(blockTypes(r.out).filter(x => x === 6).length, 1)
})

test('a picture with bytes after its image inside its length is kept whole, or the repair refused', async t => {
  const f = await setup(t); if (!f) return
  const good = await readFile(f.noMd5)
  const { body, hdr, build } = parts(good)
  const st = body(3), vc = body(4), pic = Buffer.concat([body(6), Buffer.alloc(5, 0x99)]), pad = Buffer.alloc(200)
  const data = build([hdr(3, st.length), st, hdr(4, vc.length), vc, hdr(6, pic.length), pic, hdr(1, pad.length, true), pad], body(0))
  const r = await attempt(data)
  if (r.out) assert.ok(r.out.includes(pic), 'the picture block, byte for byte')
})

// --- 4. The file changing during the repair ---------------------------------------------

test('a tag edit made while the repair runs (size and times kept) is never overwritten', async t => {
  const f = await setup(t); if (!f) return
  const good = await readFile(f.good)
  const lib = await library(Buffer.concat([good, Buffer.alloc(40), v1Tag('Old Title')]))
  const plan = await planRepair(lib.file, 'lossless')
  assert.equal(plan.refused, null)
  // An ffmpeg that, on its first call, rewrites the title in place and puts the file's times back
  const dir = await mkdtemp(join(tmpdir(), 'gt-repair-toctou-'))
  const wrapper = join(dir, 'ffmpeg')
  await writeFile(wrapper, `#!/bin/sh
if [ ! -e "${dir}/done" ]; then touch "${dir}/done"
node -e "const fs=require('fs');const p=process.argv[1];const st=fs.statSync(p);const b=fs.readFileSync(p);b.write('New Title',b.length-125,'latin1');fs.writeFileSync(p,b);fs.utimesSync(p,st.atime,st.mtime)" "${lib.file}"
fi
exec "${BINS.ffmpeg}" "$@"
`)
  await chmod(wrapper, 0o755)
  await assert.rejects(repairFile(lib.file, 'lossless', { bins: { ...bins, ffmpeg: wrapper }, expect: { size: plan.size, mtime: plan.mtime, token: plan.token! }, keep: { root: lib.root, holding: lib.holding } }), /changed/)
  const out = await readFile(lib.file)
  assert.equal(out.toString('latin1', out.length - 125, out.length - 116), 'New Title')
})

// --- The third review: lossless keeps every block but SEEKTABLE and PADDING byte for byte --------

const vcBody = (cs: string[], count = cs.length, vendor = 'reference libFLAC 1.4.3 20230623') => {
  const out: Buffer[] = []
  const f = (s: string) => { const b = Buffer.from(s); const n = Buffer.alloc(4); n.writeUInt32LE(b.length); out.push(n, b) }
  f(vendor); const c = Buffer.alloc(4); c.writeUInt32LE(count); out.push(c); cs.forEach(f)
  return Buffer.concat(out)
}
const realTags = ['TITLE=Keep Me', 'ARTIST=Real Artist', 'ALBUM=Real Album', 'MUSICBRAINZ_TRACKID=0b5e4b1a-1234']
const riff = Buffer.concat([Buffer.from('riff'), Buffer.from('LIST\x10\x00\x00\x00INFOICMT\x04\x00\x00\x00hi!\x00', 'latin1')])

/** Refused, or every one of these bodies is in the output byte for byte. */
function keptOrRefused(r: Awaited<ReturnType<typeof attempt>>, label: string, bodies: Buffer[]) {
  if (!r.out) return
  for (const b of bodies) assert.ok(r.out.includes(b), `${label}: a block was not kept byte for byte (${r.plan.changes.join(' | ')} / dropped: ${r.plan.dropped.join(' | ')})`)
}

test('a block whose type byte is flipped is never dropped as a damaged block of the other type', async t => {
  const f = await setup(t); if (!f) return
  const good = await readFile(f.good)
  const { body, hdr, build } = parts(good)
  const st = body(3), vc = body(4), pic = body(6), pad = Buffer.alloc(200)
  const zeros = Buffer.alloc(64)
  const noMd5 = Buffer.from(body(0)); noMd5.fill(0, 18, 34)
  const cases: Array<[string, Buffer, Buffer[]]> = [
    ['comments read as a PICTURE, zeros after the audio', Buffer.concat([build([hdr(3, st.length), st, hdr(6, vc.length), vc, hdr(6, pic.length), pic, hdr(1, pad.length, true), pad]), zeros]), [vc, pic]],
    ['an APPLICATION block read as a PICTURE, zeros after the audio', Buffer.concat([build([hdr(3, st.length), st, hdr(6, riff.length), riff, hdr(4, vc.length), vc, hdr(6, pic.length), pic, hdr(1, pad.length, true), pad]), zeros]), [riff, vc, pic]],
    ['comments read as a PICTURE, no MD5', build([hdr(3, st.length), st, hdr(6, vc.length), vc, hdr(6, pic.length), pic, hdr(1, pad.length, true), pad], noMd5), [vc, pic]],
    ['comments read as a CUESHEET, zeros after the audio', Buffer.concat([build([hdr(3, st.length), st, hdr(5, vc.length), vc, hdr(6, pic.length), pic, hdr(1, pad.length, true), pad]), zeros]), [vc, pic]],
  ]
  for (const [label, data, bodies] of cases) keptOrRefused(await attempt(data), label, bodies)
})

test('lossless never rebuilds a comment block: one that does not parse exactly is refused', async t => {
  const f = await setup(t); if (!f) return
  const good = await readFile(f.good)
  const { body, hdr, build } = parts(good)
  const st = body(3), pic = body(6), pad = Buffer.alloc(200)
  const flipped = vcBody(realTags)
  const low = vcBody(realTags, 1)
  const longComment = vcBody(realTags)
  let p = 4 + 'reference libFLAC 1.4.3 20230623'.length + 4
  for (let i = 0; i < 2; i++) p += 4 + longComment.readUInt32LE(p)
  longComment.writeUInt32LE(5000, p)
  for (const [label, data] of [
    ['the comment count says 1 of 4', build([hdr(3, st.length), st, hdr(4, low.length), low, hdr(6, pic.length), pic, hdr(1, pad.length, true), pad])],
    ['comment 3 runs past the block', build([hdr(3, st.length), st, hdr(4, longComment.length), longComment, hdr(6, pic.length), pic, hdr(1, pad.length, true), pad])],
  ] as const) {
    const r = await attempt(data)
    assert.ok(r.plan.refused || r.refusedAtRepair, `${label}: ${r.plan.changes.join(' | ')}`)
  }
  // A flipped type, and an APPLICATION block after a seek table 36 bytes too long
  keptOrRefused(await attempt(build([hdr(3, st.length), st, hdr(6, flipped.length), flipped, hdr(6, pic.length), pic, hdr(1, pad.length, true), pad])), 'flipped 4 to 6', [flipped, pic])
  keptOrRefused(await attempt(build([hdr(3, st.length + 36), st, hdr(2, riff.length), riff, hdr(4, flipped.length), flipped, hdr(6, pic.length), pic, hdr(1, pad.length, true), pad])), 'seek table +36', [riff, flipped, pic])
  keptOrRefused(await attempt(build([hdr(3, st.length), st, hdr(6, riff.length), riff, hdr(4, flipped.length), flipped, hdr(6, pic.length), pic, hdr(1, pad.length, true), pad])), 'APPLICATION flipped to PICTURE', [riff, flipped, pic])
})

test('a seek table whose length is too long never takes the block after it with it', async t => {
  const f = await setup(t); if (!f) return
  const good = await readFile(f.good)
  const { body, hdr, build } = parts(good)
  const vc = body(4), pic = body(6), pad = Buffer.alloc(200)
  const sp = (sample: number) => { const b = Buffer.alloc(18); b.writeUInt32BE(sample, 4); b.writeUInt16BE(4096, 16); return b }
  const st = Buffer.concat([sp(0), sp(4096)])
  for (const extra of [18, 36, 9]) {
    const data = build([hdr(3, st.length + extra), st, hdr(2, riff.length), riff, hdr(4, vc.length), vc, hdr(6, pic.length), pic, hdr(1, pad.length, true), pad])
    keptOrRefused(await attempt(data), `seek table +${extra}`, [riff, vc, pic])
  }
})

test('salvage of a file cut short removes at most one partial frame, named; anything after it is refused', async t => {
  const f = await setup(t); if (!f) return
  const good = await readFile(f.good)
  const cue = Buffer.from('REM GENRE "Rock"\nREM DATE 1999\nPERFORMER "Real Artist"\nTITLE "Real Album"\nFILE "t.flac" WAVE\n  TRACK 01 AUDIO\n    TITLE "Keep Me"\n    INDEX 01 00:00:00\n'.repeat(50))
  const lib = await library(Buffer.concat([good.subarray(0, good.length - 3000), cue]))
  const plan = await planRepair(lib.file, 'salvage')
  assert.ok(plan.refused, `cue-sheet text after the cut: ${plan.changes.join(' | ')}`)
  // A plain cut: the partial frame is named
  const cut = await library(good.subarray(0, good.length - 3000))
  const cutPlan = await planRepair(cut.file, 'salvage')
  assert.equal(cutPlan.refused, null)
  assert.ok(cutPlan.changes.some(c => /^Remove \d+ bytes after the last whole frame \(a cut-off frame\); the original is kept in the holding folder$/.test(c)), cutPlan.changes.join(' | '))
})

test('a holding copy that fails part-way is removed', async t => {
  const f = await setup(t); if (!f) return
  const lib = await library(await readFile(f.good))
  const realOpen = fsp.open
  const open = mock.method(fsp, 'open', async (...args: Parameters<typeof fsp.open>) => {
    const fh = await realOpen(...args)
    if (args[1] === 'wx') fh.sync = async () => { throw new Error('EIO: i/o error') }
    return fh
  })
  try {
    await assert.rejects(copyToHolding(await readFile(lib.file), lib.file, lib.root, lib.holding), /EIO/)
  } finally {
    open.mock.restore()
  }
  assert.deepEqual(await readdir(join(lib.holding, 'Artist', 'Album')), [])
})

// --- The fourth review: seek tables strict and simple ----------------------------------------

const seekPoint = (sample: number, offset: number) => { const b = Buffer.alloc(18); b.writeUInt32BE(sample, 4); b.writeUInt32BE(offset, 12); b.writeUInt16BE(4096, 16); return b }

test('a damaged seek table whose length covers an APPLICATION or reserved block is refused, not dropped', async t => {
  const f = await setup(t); if (!f) return
  const good = await readFile(f.good)
  const { body, hdr, build } = parts(good)
  const vc = body(4), pic = body(6), pad = Buffer.alloc(200)
  const st = Buffer.concat([seekPoint(0, 0), seekPoint(4096, 0)])
  const reserved = Buffer.from('reserved-type-block: user data that matters')
  for (const [label, type, inner] of [['APPLICATION', 2, riff], ['reserved type 100', 100, reserved]] as const) {
    const hidden = Buffer.concat([hdr(type, inner.length), inner])
    // Zeros after the audio, so the repair has something else to do
    const data = Buffer.concat([build([hdr(3, st.length + hidden.length), st, hidden, hdr(4, vc.length), vc, hdr(6, pic.length), pic, hdr(1, pad.length, true), pad]), Buffer.alloc(64)])
    keptOrRefused(await attempt(data), label, [inner, vc, pic])
  }
})

test('salvage drops an old seek table only when it is strictly one: never with the total unknown', async t => {
  const f = await setup(t); if (!f) return
  const good = await readFile(f.good)
  const { audio, body, hdr, build } = parts(good)
  const vc = body(4), pic = body(6), pad = Buffer.alloc(200)
  const si = Buffer.from(body(0)); si[13] &= 0xf0; si.writeUInt32BE(0, 14)
  const st = Buffer.concat([seekPoint(0, 0), seekPoint(4096, 100)])
  const app = Buffer.from('XAPPmy-data!!!')
  const hidden = Buffer.concat([hdr(2, app.length), app])
  const raw = [hdr(3, st.length + hidden.length), st, hidden, hdr(4, vc.length), vc, hdr(6, pic.length), pic, hdr(1, pad.length, true), pad]
  // A damaged frame in the middle, so a salvage is offered
  const meta = build(raw, si).subarray(0, -audio.length)
  const damaged = Buffer.from(audio); const mid = Math.floor(damaged.length / 2); for (let i = 0; i < 200; i++) damaged[mid + i] ^= 0x55
  keptOrRefused(await attempt(Buffer.concat([meta, damaged]), BINS.ffmpeg, 'salvage'), 'salvage, total 0', [app, vc, pic])
  // Lossless keeps it as it is
  keptOrRefused(await attempt(Buffer.concat([meta, audio, Buffer.alloc(64)])), 'lossless, total 0', [app, vc, pic])
})

test('salvage: a file signature after the cut-off frame is refused', async t => {
  const f = await setup(t); if (!f) return
  const good = await readFile(f.good)
  const layout = readFlacLayout(good)
  const last = layout.frames[layout.frames.length - 1]
  const blob = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(200, 0xa5)])
  const data = Buffer.concat([good.subarray(0, last.start + 1500), blob])
  const r = await attempt(data, BINS.ffmpeg, 'salvage')
  if (r.out) assert.ok(r.out.includes(blob), `the PNG was removed: ${r.plan.changes.join(' | ')}`)
})

test('salvage of a cut-short file with a cue sheet names the cue sheet it drops', async t => {
  const f = await setup(t); if (!f) return
  const dir = await mkdtemp(join(tmpdir(), 'gt-repair-cue-'))
  const file = join(dir, 'cue.flac')
  await writeFile(file, await readFile(f.good))
  await writeFile(join(dir, 'c.cue'), 'FILE "x.wav" WAVE\n  TRACK 01 AUDIO\n    INDEX 01 00:00:00\n  TRACK 02 AUDIO\n    INDEX 01 00:02:00\n')
  await execFileP(BINS.metaflac, [`--import-cuesheet-from=${join(dir, 'c.cue')}`, file])
  const full = await readFile(file)
  const frames = readFlacLayout(full).frames
  const lib = await library(full.subarray(0, frames[frames.length - 3].start + 700))
  const plan = await planRepair(lib.file, 'salvage')
  if (plan.refused) return
  assert.ok(plan.dropped.some(d => /cue sheet/i.test(d)), plan.dropped.join(' | '))
})
