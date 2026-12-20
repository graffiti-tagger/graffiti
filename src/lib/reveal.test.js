import { test } from 'node:test'
import assert from 'node:assert/strict'
import { revealPanel } from './reveal.js'

const fakeEl = (attrs = {}) => {
  const calls = []
  return {
    calls,
    tabIndex: -1,
    hasAttribute: name => name in attrs,
    getAttribute: name => attrs[name] ?? null,
    setAttribute: (name, value) => { attrs[name] = value; calls.push(['setAttribute', name, value]) },
    scrollIntoView: opts => calls.push(['scrollIntoView', opts]),
    focus: opts => calls.push(['focus', opts]),
  }
}

test('revealPanel scrolls the panel into view and moves focus to it', () => {
  const el = fakeEl()
  revealPanel(el, { reducedMotion: false })
  assert.deepEqual(el.calls, [
    ['setAttribute', 'tabindex', '-1'],
    ['scrollIntoView', { block: 'nearest', behavior: 'smooth' }],
    ['focus', { preventScroll: true }],
  ])
})

test('revealPanel: no smooth scrolling for reduced motion; a focusable panel keeps its tabindex', () => {
  const el = fakeEl({ tabindex: '0' })
  revealPanel(el, { reducedMotion: true })
  assert.deepEqual(el.calls, [
    ['scrollIntoView', { block: 'nearest', behavior: 'auto' }],
    ['focus', { preventScroll: true }],
  ])
})

test('revealPanel does nothing without an element', () => {
  assert.doesNotThrow(() => revealPanel(null))
})
