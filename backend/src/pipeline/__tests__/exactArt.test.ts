// fetchExactArt: the Cover Art Archive first, then (iTunes on) Apple's album
// with the release's barcode. Keyword search is never used.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fetchExactArt, exactArtSource, type ExactArtDeps } from '../exactArt.js'
import { CancelledError } from '../../cancel.js'
import type { ITunesAlbum } from '../itunes.js'

const ART = 'https://is1-ssl.mzstatic.com/image/thumb/Music/v4/aa/100x100bb.jpg'
const album = (match: ITunesAlbum['match']): ITunesAlbum => ({
  collectionId: 1, title: 'Album', artist: 'Artist', year: '2001', trackCount: 10, country: 'USA', artworkUrl100: ART, viewUrl: null, match,
})
const on = { coverArtSize: '1200' as const, itunesArt: true, itunesCountry: 'GB' }
const ids = { releaseId: 'rel', releaseGroupId: 'rg' }

function fakes(caa: Buffer | null, opts: { upcFails?: Error } = {}) {
  const calls: string[] = []
  const deps: ExactArtDeps & { itunes: ExactArtDeps['itunes'] & { search: () => Promise<never> } } = {
    fetchCoverArt: async (got, size) => { calls.push(`caa:${got.releaseId}:${size}`); return caa && { data: caa, mimeType: 'image/jpeg', source: 'release' } },
    itunes: {
      lookupUpc: async (upc, country) => { calls.push(`upc:${upc}:${country}`); if (opts.upcFails) throw opts.upcFails; return album('upc') },
      fetchArtwork: async (url, size) => { calls.push(`art:${size}`); return { data: Buffer.from('apple'), mimeType: 'image/jpeg', size: 1200, url: url.replace('100x100', '1200x1200') } },
      search: async () => { calls.push('search'); throw new Error('keyword search must not be used') },
    },
    warn: msg => calls.push(`warn:${msg}`),
  }
  return { deps, calls }
}

test('the archive has nothing: the iTunes barcode match is used at the coverArtSize setting', async () => {
  const { deps, calls } = fakes(null)
  const cover = await fetchExactArt(ids, on, { tag: '0602527290444', release: async () => '111111111111' }, deps)
  assert.equal(cover?.source, 'itunes')
  assert.equal(cover?.data.toString(), 'apple')
  assert.equal(cover?.url, 'https://is1-ssl.mzstatic.com/image/thumb/Music/v4/aa/1200x1200bb.jpg')
  assert.deepEqual(calls, ['caa:rel:-1200', 'upc:0602527290444:GB', 'art:1200'])
  assert.deepEqual(exactArtSource(cover!, 'rel'), { kind: 'itunes', url: cover?.url })
})

test('no barcode tag: the MusicBrainz release barcode is looked up', async () => {
  const { deps, calls } = fakes(null)
  const cover = await fetchExactArt(ids, { ...on, coverArtSize: 'original' }, { tag: ['not a barcode'], release: async () => '0602527290444' }, deps)
  assert.equal(cover?.source, 'itunes')
  assert.deepEqual(calls, ['caa:rel:', 'upc:0602527290444:GB', 'art:original'])
})

test('iTunes off: nothing, and Apple is never asked', async () => {
  const { deps, calls } = fakes(null)
  let askedBarcode = false
  const cover = await fetchExactArt(ids, { ...on, itunesArt: false }, { tag: '0602527290444', release: async () => { askedBarcode = true; return null } }, deps)
  assert.equal(cover, null)
  assert.deepEqual(calls, ['caa:rel:-1200'])
  assert.equal(askedBarcode, false)
})

test('no barcode anywhere: nothing, and keyword search is never used', async () => {
  const { deps, calls } = fakes(null)
  assert.equal(await fetchExactArt(ids, on, { release: async () => null }, deps), null)
  assert.deepEqual(calls, ['caa:rel:-1200'])
  assert.ok(!calls.includes('search'))
})

test('the archive has art: it is used and iTunes is not asked', async () => {
  const { deps, calls } = fakes(Buffer.from('caa'))
  let askedBarcode = false
  const cover = await fetchExactArt(ids, on, { tag: '0602527290444', release: async () => { askedBarcode = true; return null } }, deps)
  assert.equal(cover?.source, 'release')
  assert.equal(cover?.data.toString(), 'caa')
  assert.deepEqual(calls, ['caa:rel:-1200'])
  assert.equal(askedBarcode, false)
  assert.deepEqual(exactArtSource(cover!, 'rel'), { kind: 'caa', releaseId: 'rel', from: 'release' })
})

test('an iTunes failure is a warning and no art; a cancel still stops', async () => {
  const failing = fakes(null, { upcFails: new Error('iTunes Search API returned 503') })
  assert.equal(await fetchExactArt(ids, on, { tag: '0602527290444' }, failing.deps), null)
  assert.ok(failing.calls.includes('warn:Apple iTunes art not fetched: iTunes Search API returned 503'))
  const cancelled = fakes(null, { upcFails: new CancelledError() })
  await assert.rejects(fetchExactArt(ids, on, { tag: '0602527290444' }, cancelled.deps), CancelledError)
})

test('an archive failure still throws, as before', async () => {
  const { deps } = fakes(null)
  deps.fetchCoverArt = async () => { throw new Error('Cover Art Archive returned 503') }
  await assert.rejects(fetchExactArt(ids, on, { tag: '0602527290444' }, deps), /returned 503/)
})
