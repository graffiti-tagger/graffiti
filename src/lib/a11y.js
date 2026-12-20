// Keyboard helpers for elements that cannot be a real <button>,
// e.g. a row that holds block content or other controls.

// Enter or Space pressed on the element itself (not in a child input or button).
export function isActivationKey(e) {
  return (e.key === 'Enter' || e.key === ' ') && e.target === e.currentTarget
}

// Props that make an element focusable and operable like a button:
//   <div {...pressable(open)} style={...}>
export function pressable(onPress, { disabled = false } = {}) {
  if (disabled) return { role: 'button', tabIndex: -1, 'aria-disabled': true }
  return {
    role: 'button',
    tabIndex: 0,
    onClick: onPress,
    onKeyDown: e => {
      if (!isActivationKey(e)) return
      e.preventDefault()
      onPress(e)
    },
  }
}

// Keyboard model for a tree view (WAI-ARIA tree pattern).
// rows: visible rows in order, each { depth, expandable, expanded }.
// Returns { type: 'focus', index } | { type: 'expand' } | { type: 'collapse' } | { type: 'open' } | null.
export function treeKeyAction(key, rows, index) {
  const row = rows[index]
  if (!row) return null
  switch (key) {
    case 'ArrowDown':
      return index < rows.length - 1 ? { type: 'focus', index: index + 1 } : null
    case 'ArrowUp':
      return index > 0 ? { type: 'focus', index: index - 1 } : null
    case 'Home':
      return { type: 'focus', index: 0 }
    case 'End':
      return { type: 'focus', index: rows.length - 1 }
    case 'ArrowRight':
      if (!row.expandable) return null
      if (!row.expanded) return { type: 'expand' }
      return rows[index + 1]?.depth > row.depth ? { type: 'focus', index: index + 1 } : null
    case 'ArrowLeft':
      if (row.expandable && row.expanded) return { type: 'collapse' }
      for (let j = index - 1; j >= 0; j--) {
        if (rows[j].depth < row.depth) return { type: 'focus', index: j }
      }
      return null
    case 'Enter':
    case ' ':
      return { type: 'open' }
    default:
      return null
  }
}
