import React from 'react'
import { TAG_BY_KEY, TAGS } from '../../data/tags.js'
import { splitByUse } from '../../data/tagHints.js'
import TagName, { tagHintId } from '../../components/TagName.jsx'
import { ID3_GENRES_SORTED } from '../../data/id3genres.js'
import { genreOptions } from '../../components/genreOptions.js'

export const tagLabel = key => TAG_BY_KEY[key]?.label ?? key

const short = text => text.length > 40 ? `${text.slice(0, 39)}…` : text

/**
 * One tag: its display name (with where it is stored as a hover) and either
 * its value (editing false) or an input. A mandatory tag with no value says
 * so; a changed value says what it was.
 */
export default function TagField({ tagKey, scope, value, original = value, editing, mandatory, varies, fmt, genreList, onChange }) {
  const id = `${scope}-${tagKey}`.replace(/[^A-Za-z0-9_-]/g, '_')
  const hintId = TAG_BY_KEY[tagKey] ? tagHintId(scope, tagKey) : undefined
  const changed = (value ?? '') !== (original ?? '')
  const empty = (value ?? '') === ''

  let note = null
  if (editing && changed) note = <span className="note warn">{original ? `Changed · was ${short(original)}` : 'Changed · was empty'}</span>
  else if (editing && varies) note = <span className="note">Differs between tracks · leave blank to keep</span>
  else if (editing && empty && mandatory) note = <span className="note warn">Missing · mandatory</span>

  const control = {
    id,
    className: `field${changed ? ' changed' : ''}`,
    value: value ?? '',
    'aria-describedby': hintId,
    onChange: e => onChange(tagKey, e.target.value),
  }
  return (
    <div className="lib-field">
      <label className="label" htmlFor={editing ? id : undefined}>
        <TagName tagKey={tagKey} hintId={hintId} fmt={fmt} focusable={!editing} />
      </label>
      {!editing
        ? varies ? <span className="value empty">Differs between tracks</span>
          : empty ? (mandatory ? <span className="value warn">Missing · mandatory</span> : <span className="value empty">Empty</span>)
            : <span className="value">{value}</span>
        : genreList && tagKey === 'genre'
          ? <select {...control}>
              <option value="">—</option>
              {genreOptions(value, ID3_GENRES_SORTED).map(g => <option key={g} value={g}>{g}</option>)}
            </select>
          : <input {...control} placeholder={varies ? 'Differs between tracks' : mandatory ? 'Required' : ''} />}
      {note}
    </div>
  )
}

/** Tags the user can add to an editor: not read-only, not merged into another, not already shown. */
export function pickableTags(shown) {
  const skip = new Set(shown)
  return splitByUse(TAGS.filter(t => !t.readOnly && !t.mergedInto && !skip.has(t.key) && t.key !== 'acoustid_fingerprint' && t.key !== 'lyrics'))
}

/** "+ Add tag": a tag from the schema, or any other name (a custom tag, or a "name:" key). */
export function AddTag({ shown, onAdd }) {
  const [open, setOpen] = React.useState(false)
  const [custom, setCustom] = React.useState('')
  const { useful, more } = pickableTags(shown)
  const add = key => {
    const k = key.trim()
    if (!k) return
    onAdd(TAG_BY_KEY[k] ? k : k.toLowerCase())
    setCustom('')
    setOpen(false)
  }
  if (!open) return <button type="button" className="btn ghost" onClick={() => setOpen(true)} style={{ alignSelf: 'flex-start' }}>+ Add tag</button>
  return (
    <div role="group" aria-label="Add a tag" style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', maxWidth: '100%' }}>
      <select className="field" aria-label="Tag to add" defaultValue="" onChange={e => add(e.target.value)} style={{ width: 'auto', maxWidth: '100%', flex: '1 1 200px' }}>
        <option value="" disabled>Choose a tag…</option>
        <optgroup label="Useful tags">{useful.map(t => <option key={t.key} value={t.key}>{t.label}</option>)}</optgroup>
        {more.length > 0 && <optgroup label="More tags">{more.map(t => <option key={t.key} value={t.key}>{t.label}</option>)}</optgroup>}
      </select>
      <input className="field" aria-label="Or another tag name" placeholder="or another tag name" value={custom}
        onChange={e => setCustom(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') add(custom) }}
        style={{ width: 'auto', flex: '1 1 160px', minWidth: 0 }} />
      <button type="button" className="btn" onClick={() => add(custom)} disabled={!custom.trim()}>Add</button>
      <button type="button" className="btn ghost" onClick={() => setOpen(false)}>Cancel</button>
    </div>
  )
}
