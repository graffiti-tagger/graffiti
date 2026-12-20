import { test } from 'node:test'
import assert from 'node:assert/strict'
import { applyPuidPgid, type ProcessIds } from '../privileges.js'

function fakeProcess(opts: { initgroupsThrows?: boolean } = {}) {
  const calls: string[] = []
  const proc: ProcessIds = {
    getuid: () => 0,
    umask: () => 0o022,
    initgroups: (user: string | number, extra: string | number) => {
      if (opts.initgroupsThrows) throw new Error('User identifier does not exist: 1234')
      calls.push(`initgroups(${user},${extra})`)
    },
    setgroups: (groups: ReadonlyArray<string | number>) => { calls.push(`setgroups(${groups.join(',')})`) },
    setgid: (id: string | number) => { calls.push(`setgid(${id})`) },
    setuid: (id: string | number) => { calls.push(`setuid(${id})`) },
  }
  return { proc, calls }
}

test('keeps the target user\'s supplementary groups', () => {
  const { proc, calls } = fakeProcess()
  const problems = applyPuidPgid({ PUID: '1000', PGID: '100' }, proc)
  assert.deepEqual(calls, ['initgroups(1000,100)', 'setgid(100)', 'setuid(1000)'])
  assert.deepEqual(problems, [])
})

test('falls back to the PGID alone, with a warning, when PUID has no passwd entry', () => {
  const { proc, calls } = fakeProcess({ initgroupsThrows: true })
  const problems = applyPuidPgid({ PUID: '1234', PGID: '100' }, proc)
  assert.deepEqual(calls, ['setgroups(100)', 'setgid(100)', 'setuid(1234)'])
  assert.equal(problems.length, 1)
  assert.match(problems[0].problem, /supplementary groups/)
  assert.match(problems[0].problem, /1234/)
})

test('does nothing when not running as root', () => {
  const { proc, calls } = fakeProcess()
  proc.getuid = () => 1000
  assert.deepEqual(applyPuidPgid({ PUID: '1000', PGID: '100' }, proc), [])
  assert.deepEqual(calls, [])
})
