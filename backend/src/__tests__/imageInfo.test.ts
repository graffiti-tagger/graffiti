// Pixel size and format from an image's header, and picture descriptions.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { imageInfo } from '../imageInfo.js'
import { parseApicFrame } from '../art.js'
import { buildFlacPicture, parseFlacPicture } from '../drivers/flacPicture.js'

const u16le = (n: number) => { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b }
const u16be = (n: number) => { const b = Buffer.alloc(2); b.writeUInt16BE(n); return b }
const u32le = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b }
const u32be = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b }
const i32le = (n: number) => { const b = Buffer.alloc(4); b.writeInt32LE(n); return b }

test('PNG: width and height from IHDR', () => {
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), u32be(13), Buffer.from('IHDR'), u32be(640), u32be(480), Buffer.alloc(5)])
  assert.deepEqual(imageInfo(png), { mimeType: 'image/png', width: 640, height: 480 })
})

test('JPEG: the SOF segment, after APP segments', () => {
  const app1 = Buffer.concat([Buffer.from([0xff, 0xe1]), u16be(10), Buffer.alloc(8)])
  const sof = Buffer.concat([Buffer.from([0xff, 0xc2]), u16be(17), Buffer.from([8]), u16be(1190), u16be(1200), Buffer.alloc(10)])
  const jpg = Buffer.concat([Buffer.from([0xff, 0xd8]), app1, sof])
  assert.deepEqual(imageInfo(jpg), { mimeType: 'image/jpeg', width: 1200, height: 1190 })
  // DHT (0xC4) is not a frame header
  const dht = Buffer.concat([Buffer.from([0xff, 0xc4]), u16be(4), Buffer.alloc(2)])
  assert.deepEqual(imageInfo(Buffer.concat([Buffer.from([0xff, 0xd8]), dht, sof])), { mimeType: 'image/jpeg', width: 1200, height: 1190 })
})

test('GIF, BMP and WebP', () => {
  assert.deepEqual(imageInfo(Buffer.concat([Buffer.from('GIF89a'), u16le(32), u16le(16), Buffer.alloc(4)])), { mimeType: 'image/gif', width: 32, height: 16 })
  const bmp = Buffer.concat([Buffer.from('BM'), Buffer.alloc(12), u32le(40), i32le(300), i32le(-200), Buffer.alloc(4)])
  assert.deepEqual(imageInfo(bmp), { mimeType: 'image/bmp', width: 300, height: 200 })
  const riff = (chunk: string, body: Buffer) => Buffer.concat([Buffer.from('RIFF'), u32le(4 + 8 + body.length), Buffer.from('WEBP'), Buffer.from(chunk), u32le(body.length), body])
  // VP8X: 24-bit width-1 and height-1
  const vp8x = Buffer.concat([Buffer.alloc(4), Buffer.from([0xff, 0x01, 0x00]), Buffer.from([0x7f, 0x00, 0x00])])
  assert.deepEqual(imageInfo(riff('VP8X', vp8x)), { mimeType: 'image/webp', width: 512, height: 128 })
  // VP8 (lossy): frame tag, start code, 14-bit sizes
  const vp8 = Buffer.concat([Buffer.alloc(3), Buffer.from([0x9d, 0x01, 0x2a]), u16le(100), u16le(50)])
  assert.deepEqual(imageInfo(riff('VP8 ', vp8)), { mimeType: 'image/webp', width: 100, height: 50 })
  // VP8L (lossless): signature 0x2f, then 14-bit width-1 and height-1
  const bits = (100 - 1) | ((50 - 1) << 14)
  const vp8l = Buffer.concat([Buffer.from([0x2f]), u32le(bits)])
  assert.deepEqual(imageInfo(riff('VP8L', vp8l)), { mimeType: 'image/webp', width: 100, height: 50 })
})

test('not an image, or cut short: null', () => {
  assert.equal(imageInfo(Buffer.from('hello world')), null)
  assert.equal(imageInfo(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00])), null)
  assert.equal(imageInfo(Buffer.alloc(0)), null)
})

test('APIC: the description, in each text encoding', () => {
  const img = Buffer.from([1, 2, 3])
  const frame = (enc: number, desc: Buffer) => Buffer.concat([Buffer.from([enc]), Buffer.from('image/png\0', 'latin1'), Buffer.from([4]), desc, img])
  assert.deepEqual(parseApicFrame(frame(0, Buffer.from('Inlay\0', 'latin1')), false), { data: img, mimeType: 'image/png', pictureType: 4, description: 'Inlay' })
  assert.equal(parseApicFrame(frame(3, Buffer.from('Böoklet\0', 'utf8')), false)?.description, 'Böoklet')
  const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('scan2', 'utf16le'), Buffer.from([0, 0])])
  assert.equal(parseApicFrame(frame(1, utf16), false)?.description, 'scan2')
  const utf16be = Buffer.from('scan3', 'utf16le').swap16()
  assert.equal(parseApicFrame(frame(2, Buffer.concat([utf16be, Buffer.from([0, 0])])), false)?.description, 'scan3')
  assert.equal(parseApicFrame(frame(0, Buffer.from('\0')), false)?.description, '')
})

test('FLAC PICTURE: the description', () => {
  const block = buildFlacPicture({ data: Buffer.from([9, 9]), mimeType: 'image/jpeg', pictureType: 0, description: 'scan2' })
  assert.deepEqual(parseFlacPicture(block), { data: Buffer.from([9, 9]), mimeType: 'image/jpeg', pictureType: 0, description: 'scan2' })
})

test('disc folder names: cd, disc or disk and a number', async () => {
  const { isDiscFolderName } = await import('../art.js')
  for (const name of ['CD1', 'cd 2', 'Disc 1', 'disc_03', 'Disk2', 'DISC-1', 'CD1 - Live']) assert.equal(isDiscFolderName(name), true, name)
  for (const name of ['Bonus', 'Scans', 'CDs', 'Discography', 'Disc', '1']) assert.equal(isDiscFolderName(name), false, name)
})
