import React from 'react'
import { ID3_GENRES_SORTED } from '../../data/id3genres.js'
import { genreOptions } from '../../components/genreOptions.js'
import { editKeyAction } from './keyboard.js'
import { useLibraryValues, tracksLabel } from './useLibraryValues.js'
import { closestValues } from './suggest.js'

/**
 * Editing one cell. Suggestions are the tag's values already in the library
 * (a typo shows up as a value with one track). Enter saves and goes down,
 * Tab saves and goes to the next cell, Escape cancels. ArrowUp/ArrowDown
 * pick a suggestion.
 */
export default function CellEditor({ column, track, initial, original, label, onDone }) {
  const [value, setValue] = React.useState(initial)
  const [pick, setPick] = React.useState(-1)
  const done = React.useRef(false)
  const mp3Genre = column.key === 'genre' && track.fmt === 'MP3'
  // Until something is typed, look for values like this one by its first word,
  // so a near-miss spelling ("Dov Arkdy") lists next to the usual one.
  const [typed, setTyped] = React.useState(false)
  const query = typed ? value : value.trim().split(/\s+/)[0] ?? ''
  const found = useLibraryValues(column.key, query, { enabled: !mp3Genre, limit: typed ? 6 : 50 })
  const suggestions = typed ? found : closestValues(found, initial, 6)
  const listId = `grid-suggest-${track.id}-${column.key}`

  const finish = (save, move, v = value) => {
    if (done.current) return
    done.current = true
    onDone({ save, move, value: v })
  }

  const onKeyDown = e => {
    if (!mp3Genre && suggestions.length && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      e.preventDefault()
      setPick(p => {
        const n = suggestions.length
        return e.key === 'ArrowDown' ? (p + 1) % n : (p <= 0 ? n - 1 : p - 1)
      })
      return
    }
    const action = editKeyAction(e)
    if (!action) return
    e.preventDefault()
    e.stopPropagation()
    const chosen = action.save && pick >= 0 && suggestions[pick] ? suggestions[pick].value : value
    finish(action.save, action.move, chosen)
  }

  if (mp3Genre) {
    return (
      <select
        autoFocus
        className="grid-cell-input"
        aria-label={label}
        value={value}
        onChange={e => setValue(e.target.value)}
        onKeyDown={onKeyDown}
        onBlur={() => finish(true, 'none')}
      >
        <option value="">—</option>
        {genreOptions(value, ID3_GENRES_SORTED).map(g => <option key={g} value={g}>{g}</option>)}
      </select>
    )
  }

  return (
    <>
      <input
        autoFocus
        className="grid-cell-input"
        aria-label={label}
        role="combobox"
        aria-expanded={suggestions.length > 0}
        aria-controls={suggestions.length > 0 ? listId : undefined}
        aria-autocomplete="list"
        aria-activedescendant={pick >= 0 ? `${listId}-${pick}` : undefined}
        value={value}
        onChange={e => { setValue(e.target.value); setTyped(true); setPick(-1) }}
        onKeyDown={onKeyDown}
        onBlur={() => finish(true, 'none')}
      />
      {suggestions.length > 0 && (
        <div className="grid-suggest">
          <div className="hd">Values in your library</div>
          <div className="grid-values" role="listbox" id={listId} aria-label="Values in your library">
            {suggestions.map((s, i) => (
              <button
                key={s.value}
                id={`${listId}-${i}`}
                type="button"
                role="option"
                aria-selected={i === pick}
                tabIndex={-1}
                onMouseDown={e => { e.preventDefault(); finish(true, 'none', s.value) }}
              >
                <span>{s.value}</span><span className="n">{tracksLabel(s.count)}</span>
              </button>
            ))}
          </div>
          <div className="ft">Enter to keep · Esc to cancel{original ? ` · was “${original}”` : ''}</div>
        </div>
      )}
    </>
  )
}
