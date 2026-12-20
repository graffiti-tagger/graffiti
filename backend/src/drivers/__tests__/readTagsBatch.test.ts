import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BaseTagDriver, type FileInfo, type TagMap } from '../ITagDriver.js'
import { getDb } from '../../db.js'
import { queryEvents } from '../../eventLog.js'

process.env.GT_DATA_DIR = await mkdtemp(join(tmpdir(), 'gt-read-batch-'))
after(() => getDb().close())

class FakeDriver extends BaseTagDriver {
  readonly name = 'fake'
  canHandle() { return true }
  async readTags(p: string): Promise<TagMap> {
    if (p.includes('locked')) throw Object.assign(new Error(`EACCES: permission denied, open '${p}'`), { code: 'EACCES' })
    return { title: p }
  }
  async writeTags() {}
  async removeTags() {}
  async readFileInfo(p: string): Promise<FileInfo> { return { path: p, format: 'flac' } }
}

test('a file whose tags cannot be read is left out of the batch and logged, not given empty tags', async () => {
  const tags = await new FakeDriver().readTagsBatch(['/m/a.flac', '/m/locked.flac'])
  assert.deepEqual([...tags.keys()], ['/m/a.flac'])
  const event = queryEvents(getDb(), { source: 'tags' }).events.find(e => e.path === '/m/locked.flac')
  assert.equal(event?.level, 'warn')
  assert.equal(event?.details?.code, 'EACCES')
})
