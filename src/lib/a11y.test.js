import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isActivationKey, pressable, treeKeyAction } from './a11y.js'

const key = (k, extra = {}) => {
  const el = {}
  return { key: k, target: el, currentTarget: el, preventDefault() { this.prevented = true }, ...extra }
}

test('Enter and Space activate; other keys do not', () => {
  assert.equal(isActivationKey(key('Enter')), true)
  assert.equal(isActivationKey(key(' ')), true)
  assert.equal(isActivationKey(key('a')), false)
  assert.equal(isActivationKey(key('Tab')), false)
})

test('keys typed in a child control do not activate the parent', () => {
  assert.equal(isActivationKey(key('Enter', { target: {} })), false)
})

test('pressable gives a focusable button role and runs the handler on Enter and Space', () => {
  const calls = []
  const p = pressable(() => calls.push('x'))
  assert.equal(p.role, 'button')
  assert.equal(p.tabIndex, 0)
  p.onClick()
  const e = key(' ')
  p.onKeyDown(e)
  p.onKeyDown(key('Escape'))
  assert.equal(calls.length, 2)
  assert.equal(e.prevented, true, 'Space must not scroll the page')
})

test('pressable when disabled is not focusable and does nothing', () => {
  const calls = []
  const p = pressable(() => calls.push('x'), { disabled: true })
  assert.equal(p.tabIndex, -1)
  assert.equal(p['aria-disabled'], true)
  assert.equal(p.onClick, undefined)
  assert.equal(p.onKeyDown, undefined)
})

// artist (open) > album (closed); artist2 (closed)
const rows = [
  { depth: 0, expandable: true, expanded: true },
  { depth: 1, expandable: true, expanded: true },
  { depth: 2, expandable: false },
  { depth: 2, expandable: false },
  { depth: 1, expandable: true, expanded: false },
  { depth: 0, expandable: true, expanded: false },
]

test('tree: Up/Down/Home/End move focus and stop at the ends', () => {
  assert.deepEqual(treeKeyAction('ArrowDown', rows, 0), { type: 'focus', index: 1 })
  assert.deepEqual(treeKeyAction('ArrowUp', rows, 3), { type: 'focus', index: 2 })
  assert.equal(treeKeyAction('ArrowUp', rows, 0), null)
  assert.equal(treeKeyAction('ArrowDown', rows, 5), null)
  assert.deepEqual(treeKeyAction('Home', rows, 3), { type: 'focus', index: 0 })
  assert.deepEqual(treeKeyAction('End', rows, 1), { type: 'focus', index: 5 })
})

test('tree: Right expands a closed row, or moves into an open one; does nothing on a leaf', () => {
  assert.deepEqual(treeKeyAction('ArrowRight', rows, 4), { type: 'expand' })
  assert.deepEqual(treeKeyAction('ArrowRight', rows, 1), { type: 'focus', index: 2 })
  assert.equal(treeKeyAction('ArrowRight', rows, 2), null)
})

test('tree: Left collapses an open row, otherwise moves to the parent', () => {
  assert.deepEqual(treeKeyAction('ArrowLeft', rows, 1), { type: 'collapse' })
  assert.deepEqual(treeKeyAction('ArrowLeft', rows, 3), { type: 'focus', index: 1 })
  assert.deepEqual(treeKeyAction('ArrowLeft', rows, 4), { type: 'focus', index: 0 })
  assert.equal(treeKeyAction('ArrowLeft', rows, 5), null)
})

test('tree: Enter and Space open the row', () => {
  assert.deepEqual(treeKeyAction('Enter', rows, 2), { type: 'open' })
  assert.deepEqual(treeKeyAction(' ', rows, 0), { type: 'open' })
  assert.equal(treeKeyAction('x', rows, 0), null)
})
