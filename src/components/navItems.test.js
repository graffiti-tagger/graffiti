import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { navItems, activeNavId } from './navItems.js'

test('main nav: Dashboard, Library, Grid, Health, Settings; Events is not one of them', () => {
  assert.deepEqual(navItems('dashboard', null).map(it => it.id), ['dashboard', 'tree', 'grid', 'health', 'settings'])
  assert.deepEqual(navItems('dashboard', null).map(it => it.label), ['Dashboard', 'Library', 'Grid', 'Health', 'Settings'])
  assert.equal(navItems('dashboard', null).find(it => it.id === 'health').path, '/health')
})

test('Settings is highlighted while the event log is open', () => {
  const active = navItems('events', null).filter(it => it.active).map(it => it.id)
  assert.deepEqual(active, ['settings'])
  assert.deepEqual(navItems('settings', null).filter(it => it.active).map(it => it.id), ['settings'])
  assert.deepEqual(navItems('health', null).filter(it => it.active).map(it => it.id), ['health'])
})

test('the event marker sits on Settings, except while the event log is open', () => {
  const marker = active => Object.fromEntries(navItems(active, 'error').map(it => [it.id, it.marker ?? null]))
  assert.deepEqual(marker('tree'), { dashboard: null, tree: null, grid: null, health: null, settings: 'error' })
  assert.equal(marker('settings').settings, 'error')
  assert.equal(marker('events').settings, null)
})

test('Health carries the count of albums with issues, and no badge at zero or while unknown', () => {
  const badge = count => navItems('dashboard', null, count).find(it => it.id === 'health').badge
  assert.equal(badge(4), 4)
  assert.equal(badge(0), null)
  assert.equal(badge(null), null)
  assert.equal(badge(undefined), null)
  // Only Health has a badge
  assert.deepEqual(navItems('dashboard', null, 4).filter(it => it.badge).map(it => it.id), ['health'])
})

test('activeNavId: the nav item for a path', () => {
  assert.equal(activeNavId('/dashboard'), 'dashboard')
  assert.equal(activeNavId('/tree'), 'tree')
  assert.equal(activeNavId('/grid'), 'grid')
  assert.equal(activeNavId('/health'), 'health')
  assert.equal(activeNavId('/settings'), 'settings')
  assert.equal(activeNavId('/events'), 'events')
  assert.equal(activeNavId('/nowhere'), null)
})
