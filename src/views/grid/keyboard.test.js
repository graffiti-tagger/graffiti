import { test } from 'node:test'
import assert from 'node:assert/strict'
import { moveFocus, editKeyAction, nextEditable, startsTyping } from './keyboard.js'

const size = { rows: 3, cols: 4 }

test('arrow keys move the focused cell and stop at the edges; Home and End go along the row', () => {
  assert.deepEqual(moveFocus({ row: 0, col: 0 }, 'ArrowDown', size), { row: 1, col: 0 })
  assert.deepEqual(moveFocus({ row: 0, col: 0 }, 'ArrowUp', size), { row: 0, col: 0 })
  assert.deepEqual(moveFocus({ row: 1, col: 3 }, 'ArrowRight', size), { row: 1, col: 3 })
  assert.deepEqual(moveFocus({ row: 1, col: 3 }, 'ArrowLeft', size), { row: 1, col: 2 })
  assert.deepEqual(moveFocus({ row: 2, col: 2 }, 'Home', size), { row: 2, col: 0 })
  assert.deepEqual(moveFocus({ row: 2, col: 0 }, 'End', size), { row: 2, col: 3 })
  assert.deepEqual(moveFocus({ row: 1, col: 1 }, 'PageDown', size), { row: 2, col: 1 })
  assert.equal(moveFocus({ row: 1, col: 1 }, 'x', size), null)
})

test('while editing: Enter saves and goes down, Tab saves and goes to the next editable cell, Escape cancels', () => {
  assert.deepEqual(editKeyAction({ key: 'Enter' }), { save: true, move: 'down' })
  assert.deepEqual(editKeyAction({ key: 'Enter', shiftKey: true }), { save: true, move: 'up' })
  assert.deepEqual(editKeyAction({ key: 'Tab' }), { save: true, move: 'next' })
  assert.deepEqual(editKeyAction({ key: 'Tab', shiftKey: true }), { save: true, move: 'prev' })
  assert.deepEqual(editKeyAction({ key: 'Escape' }), { save: false, move: 'stay' })
  assert.equal(editKeyAction({ key: 'ArrowLeft' }), null)
})

test('Tab walks editable cells along the row, then on to the next row', () => {
  const editable = [false, true, false, true]
  assert.deepEqual(nextEditable({ row: 0, col: 1 }, 1, editable, 3), { row: 0, col: 3 })
  assert.deepEqual(nextEditable({ row: 0, col: 3 }, 1, editable, 3), { row: 1, col: 1 })
  assert.deepEqual(nextEditable({ row: 1, col: 1 }, -1, editable, 3), { row: 0, col: 3 })
  assert.equal(nextEditable({ row: 2, col: 3 }, 1, editable, 3), null)
  assert.equal(nextEditable({ row: 0, col: 0 }, 1, [false, false], 3), null)
})

test('typing a character on a focused cell starts editing with it', () => {
  assert.equal(startsTyping({ key: 'a' }), true)
  assert.equal(startsTyping({ key: 'a', ctrlKey: true }), false)
  assert.equal(startsTyping({ key: 'a', metaKey: true }), false)
  assert.equal(startsTyping({ key: 'Enter' }), false)
  assert.equal(startsTyping({ key: ' ' }), false)
})
