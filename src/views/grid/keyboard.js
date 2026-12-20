// Keyboard use of the Grid's cells, as in a spreadsheet. A cell has focus
// ({ row, col } over the visible rows and columns); arrow keys move it,
// Enter or F2 (or typing) starts editing. While editing, Enter saves and
// goes down, Tab saves and goes to the next editable cell, Escape cancels.

const clamp = (n, max) => Math.max(0, Math.min(max, n))

/** The cell focus moves to for a key, or null when the key doesn't move it. */
export function moveFocus({ row, col }, key, { rows, cols }) {
  switch (key) {
    case 'ArrowDown': case 'PageDown': return { row: clamp(row + (key === 'PageDown' ? 10 : 1), rows - 1), col }
    case 'ArrowUp': case 'PageUp': return { row: clamp(row - (key === 'PageUp' ? 10 : 1), rows - 1), col }
    case 'ArrowRight': return { row, col: clamp(col + 1, cols - 1) }
    case 'ArrowLeft': return { row, col: clamp(col - 1, cols - 1) }
    case 'Home': return { row, col: 0 }
    case 'End': return { row, col: cols - 1 }
    default: return null
  }
}

/** What a key does in a cell being edited: save or not, and where to go. Null: the input handles it. */
export function editKeyAction({ key, shiftKey }) {
  if (key === 'Enter') return { save: true, move: shiftKey ? 'up' : 'down' }
  if (key === 'Tab') return { save: true, move: shiftKey ? 'prev' : 'next' }
  if (key === 'Escape') return { save: false, move: 'stay' }
  return null
}

/** The next (dir 1) or previous (dir -1) editable cell, row by row, or null at the end. */
export function nextEditable({ row, col }, dir, editable, rows) {
  if (!editable.some(Boolean)) return null
  let r = row
  let c = col
  for (;;) {
    c += dir
    if (c >= editable.length) { c = 0; r += 1 }
    if (c < 0) { c = editable.length - 1; r -= 1 }
    if (r < 0 || r >= rows) return null
    if (editable[c]) return { row: r, col: c }
  }
}

/** Whether a key press types a character, so it starts editing the focused cell. */
export const startsTyping = e => e.key.length === 1 && e.key !== ' ' && !e.ctrlKey && !e.metaKey && !e.altKey
