import { Link } from 'react-router-dom'
import { ACTION_WORD, AUDIO_WORD, adviceGroups, adviceLink } from './decodeRepair.js'

// Decode errors grouped by cause: what happened in plain words, whether the
// audio is hurt, what to do, and the files, each with the decoder's own
// line under "Details". onRepair / onSalvage(paths): where the files can be
// repaired (FLAC); onConvert(paths): the tag format fix, for non-standard
// tags. Left out, no buttons are shown.

const fileName = p => p.split(/[\\/]/).pop() ?? p
const AUDIO_COLOR = { intact: 'var(--green)', damaged: 'var(--pink)', unknown: 'var(--yellow)' }

function CauseGroup({ group, onRepair, onSalvage, onConvert }) {
  const a = group.advice
  const link = adviceLink(a)
  const convert = onConvert && group.convertPaths.length > 0
  return (
    <li data-cause={group.cause} style={{ display: 'flex', flexDirection: 'column', gap: 4, padding: '8px 0', borderBottom: '1px solid var(--line-soft)' }}>
      <div style={{ display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap', fontSize: 12 }}>
        <span style={{ fontWeight: 600 }}>{a.title}</span>
        <span style={{ fontSize: 11, color: AUDIO_COLOR[a.audio] }}>{AUDIO_WORD[a.audio]}</span>
        <span style={{ fontSize: 11, color: 'var(--ink-3)' }}>· {ACTION_WORD[a.action]}</span>
        <span className="mono" style={{ fontSize: 10, color: 'var(--ink-4)' }}>{group.files.length} file{group.files.length !== 1 ? 's' : ''}</span>
      </div>
      <div style={{ fontSize: 12, color: 'var(--ink-2)' }}>{a.explanation}</div>
      <div style={{ fontSize: 12, color: 'var(--ink-3)' }}>
        {a.actionText}
        {link && <> <Link to={link.to} state={link.state} style={{ color: 'var(--cyan)' }}>{link.label}</Link></>}
      </div>
      {((onRepair && group.repairPaths.length > 0) || (onSalvage && group.salvagePaths.length > 0) || convert) && (
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          {onRepair && group.repairPaths.length > 0 && (
            <button type="button" className="btn sm" onClick={() => onRepair(group.repairPaths)}>
              Repair {group.repairPaths.length > 1 ? `${group.repairPaths.length} files` : ''}…
            </button>
          )}
          {onSalvage && group.salvagePaths.length > 0 && (
            <button type="button" className="btn sm" title="Optional: keeps the intact audio and loses the damaged part" onClick={() => onSalvage(group.salvagePaths)}>
              Salvage (loses audio)…
            </button>
          )}
          {convert && (
            <button type="button" className="btn sm" onClick={() => onConvert(group.convertPaths)}>
              Convert tag formats{group.convertPaths.length > 1 ? ` (${group.convertPaths.length} files)` : ''}…
            </button>
          )}
        </div>
      )}
      <ul style={{ listStyle: 'none', margin: 0, padding: '0 0 0 12px' }}>
        {group.files.map(f => (
          <li key={`${f.path}\u0000${f.key}`} style={{ fontSize: 11, padding: '2px 0' }}>
            <span className="mono" style={{ color: 'var(--ink-3)', overflowWrap: 'anywhere' }}>{fileName(f.path)}</span>
            {(f.advice.raw || f.detail) && (
              <details style={{ display: 'inline-block', marginLeft: 8, verticalAlign: 'top' }}>
                <summary style={{ cursor: 'pointer', color: 'var(--ink-4)' }}>Details</summary>
                <span className="mono" style={{ display: 'block', color: 'var(--ink-3)', overflowWrap: 'anywhere' }}>{f.advice.raw ?? f.detail}</span>
              </details>
            )}
          </li>
        ))}
      </ul>
    </li>
  )
}

/** The hits with advice, grouped by cause; renders nothing when none has advice. */
export function CauseGroups({ hits, onRepair, onSalvage, onConvert }) {
  const { groups } = adviceGroups(hits)
  if (!groups.length) return null
  return (
    <ul aria-label="Files by cause" style={{ listStyle: 'none', margin: 0, padding: 0 }}>
      {groups.map(g => <CauseGroup key={g.cause} group={g} onRepair={onRepair} onSalvage={onSalvage} onConvert={onConvert} />)}
    </ul>
  )
}

export default CauseGroups
