import React from 'react'
import { TAGS, TAG_BY_KEY, refreshTagSchema } from '../data/tags.js'
import { getJSON, sendJSON, errorMessage } from '../lib/api.js'
import { toast } from './Toast.jsx'
import {
  FORMAT_LABELS, KEY_FORMATS, changedKeys, describeFormats, describeMoves, keyFromName, labelAndKey, labelOf, mergeTargets, showValue,
} from '../views/tagMapping.js'

const NEW = '\0new'

/**
 * "Same tag as…": merge a tag into another (or into a new tag) by giving
 * that tag a name per format, after a preview of what moves. With reset,
 * undoes a merge (or a tag's own names) after the same preview. Files are
 * never written; only how Graffiti reads and names their tags changes.
 */
export default function SameTagDialog({ from, reset, onClose }) {
  const [target, setTarget] = React.useState('')
  const [newName, setNewName] = React.useState('')
  const [keys, setKeys] = React.useState({})
  const [preview, setPreview] = React.useState(null)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState(null)

  const targets = React.useMemo(() => from ? mergeTargets(TAGS, from) : [], [from])
  const isNew = target === NEW
  const intoKey = isNew ? keyFromName(newName) : target
  const into = isNew ? undefined : TAG_BY_KEY[target]

  // The names the merge would give: the merged tag's where it is found, else the target's own
  React.useEffect(() => {
    if (reset || !from || !intoKey) { setKeys({}); return }
    let live = true
    getJSON(`/api/tags/mappings/proposal?from=${encodeURIComponent(from.key)}&into=${encodeURIComponent(intoKey)}`)
      .then(r => { if (live) setKeys(r.keys ?? {}) })
      .catch(e => { if (live) setError(errorMessage(e)) })
    return () => { live = false }
  }, [from, intoKey, reset])

  const body = React.useMemo(() => {
    if (reset) return { change: { kind: 'reset', ...reset } }
    if (!intoKey) return null
    return {
      change: { kind: 'set', key: intoKey, keys: changedKeys(into, keys), mergedFrom: from.key },
      ...(isNew ? { label: newName.trim(), group: 'other' } : {}),
    }
  }, [reset, intoKey, into, keys, from, isNew, newName])

  const runPreview = React.useCallback(async () => {
    if (!body) return
    setBusy(true); setError(null)
    try { setPreview(await sendJSON('/api/tags/mappings/preview', 'POST', body)) }
    catch (e) { setError(errorMessage(e)); setPreview(null) }
    finally { setBusy(false) }
  }, [body])

  // An undo shows what it does straight away
  React.useEffect(() => { if (reset) runPreview() }, [reset]) // eslint-disable-line react-hooks/exhaustive-deps

  const apply = async () => {
    setBusy(true); setError(null)
    try {
      const r = await sendJSON('/api/tags/mappings', 'POST', body)
      await refreshTagSchema()
      window.dispatchEvent(new CustomEvent('gt:library-refresh'))
      toast(`${reset ? 'Done' : 'Merged'}: ${r.tracks} file${r.tracks === 1 ? '' : 's'} now read differently. No file was changed.`)
      onClose()
    } catch (e) { setError(errorMessage(e)) } finally { setBusy(false) }
  }

  const edit = fn => { fn(); setPreview(null) }
  const title = reset
    ? (reset.mergedFrom ? `Unmerge ${labelOf(TAG_BY_KEY, reset.mergedFrom)}` : `Reset the names of ${labelOf(TAG_BY_KEY, reset.key)}`)
    : `${from.label}: same tag as…`

  return (
    <div className="dialog-backdrop" style={{ zIndex: 200 }}>
      <div className="dialog" role="dialog" aria-modal="true" aria-label={title} style={{ width: 720, maxHeight: '85dvh', padding: 20, gap: 12 }}>
        <strong>{title.toUpperCase()}</strong>
        <div style={{ fontSize: 12, color: 'var(--ink-3)' }}>
          {reset
            ? 'Each name goes back to being read as it was before. No file is changed.'
            : 'Read this tag as the same tag as another: one name, one column. Each format keeps its own name in the files, and a value you write goes to the file’s own name. No file is changed by this.'}
        </div>

        {!reset && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8, fontSize: 13 }}>
            <label style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              <span style={{ width: 90 }}>Same tag as</span>
              <select className="field" value={target} onChange={e => edit(() => setTarget(e.target.value))} style={{ flex: 1, minWidth: 200 }}>
                <option value="">Choose a tag…</option>
                {targets.map(t => <option key={t.key} value={t.key}>{t.label} ({t.key})</option>)}
                <option value={NEW}>A new tag…</option>
              </select>
            </label>
            {isNew && (
              <label style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                <span style={{ width: 90 }}>Name</span>
                <input className="field" value={newName} placeholder="e.g. Mood" onChange={e => edit(() => setNewName(e.target.value))} style={{ flex: 1, minWidth: 200 }} />
                {intoKey && <span style={{ fontSize: 11, fontFamily: 'var(--f-mono)', color: 'var(--ink-4)' }}>{intoKey}</span>}
              </label>
            )}
            {intoKey && (
              <fieldset style={{ border: '1px solid var(--line-soft)', padding: 10, margin: 0, display: 'flex', flexDirection: 'column', gap: 6 }}>
                <legend style={{ fontSize: 12, fontWeight: 700 }}>Name in each format</legend>
                {KEY_FORMATS.map(f => {
                  const locked = into?.formatKeys?.[f]?.editable === false
                  return (
                    <label key={f} style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                      <span style={{ width: 80, fontSize: 12 }}>{FORMAT_LABELS[f]}</span>
                      <input className="field" aria-label={`${FORMAT_LABELS[f]} name`} value={keys[f] ?? ''} disabled={locked}
                        onChange={e => edit(() => setKeys(k => ({ ...k, [f]: e.target.value })))}
                        style={{ flex: 1, fontFamily: 'var(--f-mono)', fontSize: 12 }} />
                    </label>
                  )
                })}
                <div style={{ fontSize: 11, color: 'var(--ink-4)' }}>MP3: TXXX:&lt;description&gt; or a text frame such as TMOO. M4A: the name of a ----:com.apple.iTunes atom.</div>
              </fieldset>
            )}
          </div>
        )}

        {error && <div role="alert" style={{ color: 'var(--pink)', fontSize: 13 }}>{error}</div>}

        {preview && (
          <div aria-label="Preview" style={{ flex: '1 1 auto', minHeight: 0, overflow: 'auto', fontSize: 12, overflowWrap: 'anywhere', border: '1px solid var(--line-soft)', padding: 10 }}>
            {preview.fileCount === 0 && preview.formats.length === 0 && <div>Nothing changes.</div>}
            {describeFormats(preview).map(line => <div key={line}>{line}</div>)}
            <div style={{ marginTop: 6, fontWeight: 600 }}>{preview.fileCount} file{preview.fileCount === 1 ? '' : 's'} read differently</div>
            {describeMoves(preview, TAG_BY_KEY).map(line => <div key={line}>{line}</div>)}
            {preview.conflictCount > 0 && (
              <div style={{ marginTop: 8 }}>
                <div style={{ color: 'var(--yellow)', fontWeight: 600 }}>
                  {preview.conflictCount} file{preview.conflictCount === 1 ? ' has' : 's have'} values under both names. Both are kept and shown{reset ? '' : '; a write goes only to the name chosen here'}.
                </div>
                {preview.conflicts.map(c => (
                  <div key={`${c.path}\0${c.key}`} style={{ padding: '4px 0', borderBottom: '1px solid var(--line-soft)' }}>
                    <div style={{ color: 'var(--ink-3)' }}>{c.path}</div>
                    {c.values.map(v => <div key={v.key}>{labelAndKey(TAG_BY_KEY, v.key)}: {showValue(v.value)}</div>)}
                  </div>
                ))}
              </div>
            )}
            {preview.files.length > 0 && (
              <details style={{ marginTop: 8 }}>
                <summary>Files{preview.fileCount > preview.files.length ? ` (first ${preview.files.length})` : ''}</summary>
                {preview.files.map(f => (
                  <div key={f.path} style={{ padding: '3px 0' }}>
                    <div style={{ color: 'var(--ink-3)' }}>{f.path}</div>
                    {f.moves.map(m => <div key={m.from}>{labelAndKey(TAG_BY_KEY, m.from)} → {labelAndKey(TAG_BY_KEY, m.to)}: {showValue(m.value)}</div>)}
                  </div>
                ))}
              </details>
            )}
          </div>
        )}

        <div className="dialog-bar wrap" style={{ gap: 8 }}>
          {!reset && <button className="btn" disabled={busy || !body || (isNew && !newName.trim())} onClick={runPreview}>Preview</button>}
          <button className="btn primary" disabled={busy || !preview} onClick={apply}>
            {reset ? (reset.mergedFrom ? 'Unmerge' : 'Reset names') : 'Merge'}
          </button>
          <button className="btn" disabled={busy} onClick={onClose}>Cancel</button>
        </div>
      </div>
    </div>
  )
}
