import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { navItems } from './navItems.js'

test('Events is not a main nav item', () => {
  assert.deepEqual(navItems('dashboard', null).map(it => it.id), ['dashboard', 'tree', 'grid', 'settings'])
})

test('Settings is highlighted while the event log is open', () => {
  const active = navItems('events', null).filter(it => it.active).map(it => it.id)
  assert.deepEqual(active, ['settings'])
  assert.deepEqual(navItems('settings', null).filter(it => it.active).map(it => it.id), ['settings'])
})

test('the event marker sits on Settings, except while the event log is open', () => {
  const marker = active => Object.fromEntries(navItems(active, 'error').map(it => [it.id, it.marker ?? null]))
  assert.deepEqual(marker('tree'), { dashboard: null, tree: null, grid: null, settings: 'error' })
  assert.equal(marker('settings').settings, 'error')
  assert.equal(marker('events').settings, null)
})
