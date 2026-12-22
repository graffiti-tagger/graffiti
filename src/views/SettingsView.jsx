import React from 'react'
import { Link, useLocation, useNavigate } from 'react-router-dom'
import { TopNav, StatusBar, Marker } from '../components/shell.jsx'
import { FileBrowser } from '../components/FileBrowser.jsx'
import { PATH_PLACEHOLDER_TAGS, TAG_GROUPS, TAGS_BY_GROUP, TAG_BY_KEY, useTagSchemaVersion, refreshTagSchema } from '../data/tags.js'
import TagName, { tagHintId } from '../components/TagName.jsx'
import { isRenamed, renameRequest } from './tagLabels.js'
import { canMergeFrom, hasMappedKeys } from './tagMapping.js'
import SameTagDialog from '../components/SameTagDialog.jsx'
import { useIsMobile } from '../hooks/useBreakpoint.js'
import { useEventMarker } from '../hooks/useEventMarker.js'
import { useAppVersion } from '../hooks/useAppVersion.js'
import { previewPath } from './pathPreview.js'
import { getJSON, sendJSON, errorMessage } from '../lib/api.js'
import { toast } from '../components/Toast.jsx'
import CancelJobButton from '../components/CancelJobButton.jsx'
import { cancelledText } from '../components/jobs.js'
import { hasSecret, setSecret, clearSecret } from './settingsSecrets.js'
import { artPolicy, checkSettings, withCheck } from './healthPolicy.js'
import { FOLDER_ART_NAMES, ITUNES_COUNTRIES } from './library/coverArt.js'
import { CostBadge } from '../components/IntegrityRuns.jsx'
import { TAG_FORMAT_SETTINGS, tagFormatValue, withTagFormat } from '../components/tagFormats.js'

// Gives controls inside a SettingRow the row's label as their accessible name.
const RowLabelContext = React.createContext(undefined)

const SettingRow = ({ label, hint, children, style }) => {
  const isMobile = useIsMobile()
  const labelId = React.useId()
  return (
    <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr" : "240px 1fr", gap: isMobile ? 6 : 24, padding: "14px 0", borderBottom: "1px solid var(--line-soft)", ...style }}>
      <div>
        <div id={labelId} style={{ fontSize: 13, fontWeight: 600 }}>{label}</div>
        {hint && <div style={{ fontSize: 12, color: "var(--ink-3)", marginTop: 3 }}>{hint}</div>}
      </div>
      <div><RowLabelContext.Provider value={labelId}>{children}</RowLabelContext.Provider></div>
    </div>
  )
}

const Toggle = ({ on, onChange, disabled }) => {
  const labelId = React.useContext(RowLabelContext)
  return (
  <button type="button" role="switch" aria-checked={!!on} aria-labelledby={labelId} disabled={disabled} onClick={() => onChange(!on)} style={{
    display: "inline-block", width: 42, height: 24, padding: 0,
    background: on ? "var(--green)" : "var(--bg-3)",
    border: "1.5px solid var(--line)",
    position: "relative", cursor: "pointer", verticalAlign: "middle",
  }}>
    <span aria-hidden="true" style={{
      position: "absolute", top: 2, left: on ? 21 : 1,
      width: 17, height: 17,
      background: "var(--ink)",
      transition: "left 120ms",
    }} />
  </button>
  )
}

// The folder image name: a common one, or one of your own
const FolderArtName = ({ value, onChange }) => {
  const labelId = React.useContext(RowLabelContext)
  const [editing, setEditing] = React.useState(!FOLDER_ART_NAMES.includes(value))
  const custom = editing || !FOLDER_ART_NAMES.includes(value)
  const [text, setText] = React.useState(FOLDER_ART_NAMES.includes(value) ? '' : value)
  const valid = /^[^/\\.][^/\\]*\.(jpe?g|png|webp|gif|bmp)$/i.test(text)
  return (
    <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
      <select className="field" aria-labelledby={labelId} value={custom ? "custom" : value} onChange={e => {
        if (e.target.value === "custom") { setEditing(true); if (valid) onChange(text) } else { setEditing(false); onChange(e.target.value) }
      }}>
        {FOLDER_ART_NAMES.map(n => <option key={n} value={n}>{n}</option>)}
        <option value="custom">Custom…</option>
      </select>
      {custom && (
        <input className="field mono" aria-label="Custom folder image name" value={text} style={{ width: 180 }}
          onChange={e => { setText(e.target.value); if (/^[^/\\.][^/\\]*\.(jpe?g|png|webp|gif|bmp)$/i.test(e.target.value)) onChange(e.target.value) }} />
      )}
      {custom && !valid && <span role="alert" style={{ fontSize: 12, color: "var(--pink)" }}>A file name ending in .jpg, .png, .webp, .gif or .bmp</span>}
    </div>
  )
}

const TAG_MODE_COLOR = {
  mandatory: 'var(--green)',
  optional:  'var(--cyan)',
  ignored:   'var(--ink-3)',
}

const TagModeToggle = ({ tagKey, value, onChange, readOnly, art }) => {
  // Art types are checked or not: the front cover offers Optional as it
  // always did, the others Ignored (their default)
  const opts = tagKey === 'cover_art'
    ? ['mandatory', 'optional']
    : art
      ? ['mandatory', 'ignored']
      : readOnly
      ? ['optional', 'ignored']
      : ['mandatory', 'optional', 'ignored']
  return (
    <div style={{ display: 'inline-flex', border: '1.5px solid var(--line)', flexShrink: 0 }}>
      {opts.map((opt, i) => {
        const active = value === opt
        return (
          <button key={opt} aria-pressed={active} onClick={() => onChange(opt)} style={{
            padding: '3px 11px', minHeight: 24, fontSize: 11, fontWeight: active ? 700 : 400,
            letterSpacing: '0.04em',
            background: active ? TAG_MODE_COLOR[opt] : 'var(--bg-2)',
            color: active ? 'oklch(0.12 0 0)' : 'var(--ink-3)',
            border: 'none',
            borderLeft: i > 0 ? '1px solid var(--line)' : 'none',
            cursor: 'pointer',
          }}>{opt.charAt(0).toUpperCase() + opt.slice(1)}</button>
        )
      })}
    </div>
  )
}

// A secret the server never sends back: shows "saved" when one is stored,
// typing replaces it, Clear removes it.
const SecretField = ({ mb, field, onChange, type = "text", placeholder }) => {
  const stored = mb[`${field}Set`] && !mb[field]
  const labelId = React.useContext(RowLabelContext)
  return (
    <div style={{ display: "flex", gap: 6 }}>
      <input
        aria-labelledby={labelId}
        type={type}
        className="field"
        autoComplete="off"
        value={mb[field] ?? ''}
        onChange={e => onChange(setSecret(mb, field, e.target.value))}
        placeholder={stored ? "Saved (hidden). Type to replace" : placeholder}
      />
      {hasSecret(mb, field) && <button className="btn" onClick={() => onChange(clearSecret(mb, field))}>Clear</button>}
    </div>
  )
}

const PathField = ({ value, onChange, mode = "dir" }) => {
  const [open, setOpen] = React.useState(false)
  const labelId = React.useContext(RowLabelContext)
  return (
    <>
      <div style={{ display: "flex", gap: 6, minWidth: 0 }}>
        <input
          aria-labelledby={labelId}
          className="field path"
          value={value}
          onChange={e => onChange(e.target.value)}
          style={{ minWidth: 0 }}
        />
        <button className="btn" onClick={() => setOpen(true)}>Browse…</button>
      </div>
      {open && (
        <FileBrowser
          initialPath={value}
          mode={mode}
          onSelect={p => { onChange(p); setOpen(false) }}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  )
}

const TOOLS = [
  { key: "metaflac",      label: "metaflac",      desc: "FLAC tag I/O"           },
  { key: "vorbiscomment", label: "vorbiscomment",  desc: "OGG Vorbis tag I/O"     },
  { key: "AtomicParsley", label: "AtomicParsley",  desc: "M4A / AAC atom I/O"     },
  { key: "fpcalc",        label: "fpcalc",         desc: "AcoustID fingerprinter" },
  { key: "rsgain",        label: "rsgain",         desc: "ReplayGain calculator"  },
  { key: "ffprobe",       label: "ffprobe",        desc: "Audio stream analysis"  },
  { key: "ffmpeg",        label: "ffmpeg",         desc: "Audio decoding / spectral analysis" },
  { key: "flac",          label: "flac",           desc: "FLAC decode test (MD5)" },
]

const EXAMPLE_VALUES = {
  "%albumartist%": "Bad Brains", "%artist%": "Bad Brains",
  "%album%": "Bad Brains", "%date%": "1982",
  "%tracknumber%": "03", "%title%": "Attitude",
  "%genre%": "Hardcore Punk", "%extension%": "flac",
}

// A tag's name in Settings → Tags, with Rename and, for a renamed tag, Reset
const TagLabel = ({ tag }) => {
  const [editing, setEditing] = React.useState(false)
  const [value, setValue] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState(null)
  const save = async label => {
    setBusy(true); setError(null)
    try {
      const r = await fetch('/api/tags/schema/definitions', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(renameRequest(tag, label)),
      })
      if (!r.ok && r.status !== 204) throw new Error((await r.json().catch(() => ({}))).error ?? `HTTP ${r.status}`)
      await refreshTagSchema()
      setEditing(false)
    } catch (e) { setError(e.message) } finally { setBusy(false) }
  }
  const linkStyle = { fontSize: 11, color: "var(--cyan)", marginLeft: 8 }
  if (editing) return (
    <form style={{ display: "inline-flex", gap: 6, alignItems: "center", flexWrap: "wrap" }} onSubmit={e => { e.preventDefault(); save(value) }}>
      <input className="field" autoFocus aria-label={`Name for ${tag.key}`} value={value} placeholder={tag.defaultLabel}
        onChange={e => setValue(e.target.value)} onKeyDown={e => e.key === 'Escape' && setEditing(false)}
        style={{ width: 220, padding: "3px 6px", fontSize: 13 }} />
      <button className="btn sm" type="submit" disabled={busy}>Save</button>
      <button className="btn ghost sm" type="button" onClick={() => setEditing(false)}>Cancel</button>
      {error && <span role="alert" style={{ fontSize: 11, color: "var(--pink)" }}>{error}</span>}
    </form>
  )
  return (
    <>
      <span style={{ fontSize: 13, fontWeight: 600 }}><TagName tagKey={tag.key} hintId={tagHintId('policy', tag.key)} /></span>
      <button type="button" className="text-btn" style={linkStyle} aria-label={`Rename ${tag.label}`} onClick={() => { setValue(tag.label); setEditing(true) }}>Rename</button>
      {isRenamed(tag) && (
        <button type="button" className="text-btn" style={linkStyle} disabled={busy} aria-label={`Reset ${tag.label} to ${tag.defaultLabel}`} title={`Back to ${tag.defaultLabel}`} onClick={() => save(null)}>Reset</button>
      )}
      {error && <span role="alert" style={{ fontSize: 11, color: "var(--pink)", marginLeft: 8 }}>{error}</span>}
    </>
  )
}

const TagManagerPanel = () => {
  const [open, setOpen] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [msg, setMsg] = React.useState(null)
  const [newKey, setNewKey] = React.useState("")
  const [newLabel, setNewLabel] = React.useState("")
  const [newGroup, setNewGroup] = React.useState("content")
  const [newPlaceholder, setNewPlaceholder] = React.useState("")
  const [vocabKey, setVocabKey] = React.useState("id3_genre")
  const [vocabValue, setVocabValue] = React.useState("")

  const call = async (method, url, body) => {
    setBusy(true); setMsg(null)
    try {
      const r = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      if (!r.ok && r.status !== 204) throw new Error((await r.json().catch(() => ({}))).error ?? `HTTP ${r.status}`)
      await refreshTagSchema()
      setMsg({ ok: true })
    } catch (e) { setMsg({ error: e.message }) } finally { setBusy(false) }
  }

  if (!open) return (
    <div style={{ marginBottom: 20 }}>
      <button className="btn sm" onClick={() => setOpen(true)}>Manage tags & vocabularies…</button>
    </div>
  )

  return (
    <div style={{ marginBottom: 24, padding: 14, background: "var(--bg-2)", border: "1.5px solid var(--line)" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 10 }}>
        <div className="label" style={{ margin: 0, flex: 1 }}>Tag manager</div>
        {msg && <span style={{ fontSize: 12, color: msg.error ? "var(--pink)" : "var(--green)" }}>{msg.error ?? "Saved"}</span>}
        <button className="btn sm" onClick={() => setOpen(false)}>Close</button>
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 16 }}>
        <div>
          <div style={{ fontSize: 12, fontWeight: 700, marginBottom: 6 }}>Add / update tag</div>
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            <input className="field" placeholder="key (e.g. mood)" value={newKey} onChange={e => setNewKey(e.target.value)} />
            <input className="field" placeholder="label (e.g. Mood)" value={newLabel} onChange={e => setNewLabel(e.target.value)} />
            <select className="field" value={newGroup} onChange={e => setNewGroup(e.target.value)}>
              {TAG_GROUPS.map(g => <option key={g.key} value={g.key}>{g.label}</option>)}
            </select>
            <input className="field" placeholder="placeholder (optional, e.g. %mood%)" value={newPlaceholder} onChange={e => setNewPlaceholder(e.target.value)} />
            <button className="btn primary sm" disabled={busy || !newKey || !newLabel} onClick={() => call('PUT', '/api/tags/schema/definitions', {
              // Only what this form edits: the server keeps an existing tag's
              // other settings and fills defaults for a new one.
              key: newKey, label: newLabel, group: newGroup,
              ...(newPlaceholder ? { placeholder: newPlaceholder } : {}),
            })}>Save tag</button>
          </div>

          <div style={{ fontSize: 12, fontWeight: 700, margin: "14px 0 6px" }}>Add vocabulary value</div>
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            <input className="field" placeholder="vocab key (e.g. id3_genre)" value={vocabKey} onChange={e => setVocabKey(e.target.value)} />
            <input className="field" placeholder="value" value={vocabValue} onChange={e => setVocabValue(e.target.value)} />
            <button className="btn sm" disabled={busy || !vocabKey || !vocabValue} onClick={async () => { await call('PUT', '/api/tags/schema/vocabularies', { vocabKey, value: vocabValue }); setVocabValue("") }}>Add value</button>
          </div>
        </div>

        <div>
          <div style={{ fontSize: 12, fontWeight: 700, marginBottom: 6 }}>Existing tags</div>
          <div style={{ maxHeight: 260, overflowY: "auto", border: "1px solid var(--line-soft)" }}>
            {TAGS_BY_GROUP && Object.values(TAGS_BY_GROUP).flat().map(t => (
              <div key={t.key} style={{ display: "flex", alignItems: "center", gap: 8, padding: "3px 8px", borderBottom: "1px solid var(--line-soft)", fontSize: 12 }}>
                <span style={{ fontFamily: "var(--f-mono)", color: "var(--ink-3)" }}>{t.key}</span>
                <span style={{ flex: 1 }}><TagName tagKey={t.key} focusable={false} /></span>
                {t.readOnly && <span style={{ fontSize: 10, color: "var(--ink-4)" }}>ro</span>}
                <button className="btn ghost" aria-label={`Delete ${t.key}`} style={{ padding: "0 6px", fontSize: 10 }} disabled={busy} onClick={() => call('DELETE', '/api/tags/schema/definitions', { key: t.key })}>×</button>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  )
}

const SettingsView = ({ onAddMusic }) => {
  useTagSchemaVersion()
  const isMobile = useIsMobile()
  const navigate = useNavigate()
  const location = useLocation()
  const eventMarker = useEventMarker()
  const appVersion = useAppVersion()
  const [config, setConfig] = React.useState(null)
  const [saveState, setSaveState] = React.useState("idle") // idle | saving | saved | error
  const [saveError, setSaveError] = React.useState(null)
  // Another page can open a section: navigate('/settings', { state: { section: 'tags' } })
  const [section, setSection] = React.useState(() => location.state?.section ?? "folders")
  const [mobileShowContent, setMobileShowContent] = React.useState(() => Boolean(location.state?.section))

  const userChanged = React.useRef(false)
  const saveTimer = React.useRef(null)

  // Load on mount
  React.useEffect(() => {
    getJSON('/api/settings')
      .then(data => {
        if (!data || typeof data !== 'object') throw new Error('Unexpected response from /api/settings')
        setConfig(data)
      })
      .catch(e => { setSaveError(errorMessage(e)); setSaveState("error") })
  }, [])

  // Auto-save on change (debounced, skips initial load)
  React.useEffect(() => {
    if (!config || !userChanged.current) return
    setSaveState("saving")
    clearTimeout(saveTimer.current)
    saveTimer.current = setTimeout(() => {
      sendJSON('/api/settings', 'PUT', config)
        .then(() => {
          setSaveError(null)
          setSaveState("saved")
          setTimeout(() => setSaveState(st => (st === "saved" ? "idle" : st)), 2000)
          // Follow-ups only run after a successful save; on failure the flag stays set for the next save.
          if (tagSettingsChanged.current) {
            tagSettingsChanged.current = false
            setRecomputingHealth(true)
            sendJSON('/api/library/recompute-health', 'POST')
              .catch(e => toast(`Settings saved, but health scores were not recalculated: ${errorMessage(e)}`, { tone: 'error', timeout: 8000 }))
              .finally(() => setRecomputingHealth(false))
          }
        })
        .catch(e => {
          const msg = errorMessage(e)
          setSaveError(msg)
          setSaveState("error")
          toast(`Settings not saved: ${msg}`, { tone: 'error', timeout: 8000 })
        })
    }, 800)
    return () => clearTimeout(saveTimer.current)
  }, [config])

  // All user-driven updates go through these helpers so we know to save
  const set = key => value => {
    userChanged.current = true
    setConfig(c => ({ ...c, [key]: value }))
  }
  const setMb = key => value => {
    userChanged.current = true
    setConfig(c => ({ ...c, musicbrainz: { ...c.musicbrainz, [key]: value } }))
  }
  const setMbSecrets = mb => {
    userChanged.current = true
    setConfig(c => ({ ...c, musicbrainz: mb }))
  }
  const setBin = key => value => {
    userChanged.current = true
    setConfig(c => ({ ...c, bins: { ...c.bins, [key]: value } }))
  }
  const setTagSetting = (key, value) => {
    userChanged.current = true
    tagSettingsChanged.current = true
    setConfig(c => ({ ...c, tagSettings: { ...c.tagSettings, [key]: value } }))
  }
  const setHealthCheck = (group, id, patch) => {
    userChanged.current = true
    tagSettingsChanged.current = true
    setConfig(c => ({ ...c, healthChecks: withCheck(c.healthChecks, group, id, patch) }))
  }
  const setTagFormat = (path, value) => {
    userChanged.current = true
    // Which formats are wanted decides the Tag formats check: scores follow
    if (path !== 'conflict') tagSettingsChanged.current = true
    setConfig(c => ({ ...c, tagFormats: withTagFormat(c.tagFormats, path, value) }))
  }
  const setGroupTagSettings = (groupKey, value) => {
    const tags = TAGS_BY_GROUP[groupKey] ?? []
    userChanged.current = true
    tagSettingsChanged.current = true
    setConfig(c => {
      const next = { ...c.tagSettings }
      for (const t of tags) {
        if (value === 'mandatory' && t.readOnly) continue
        next[t.key] = value
      }
      return { ...c, tagSettings: next }
    })
  }

  const [rebuilding, setRebuilding] = React.useState(false)
  // The rebuild job's id and status, for Cancel
  const [rebuildJob, setRebuildJob] = React.useState(null)
  const [rebuildResult, setRebuildResult] = React.useState(null)
  const rebuildPollTimer = React.useRef(null)

  const pollRebuildStatus = React.useCallback(() => {
    fetch('/api/library/rebuild/status')
      .then(r => r.json())
      .then(status => {
        setRebuildJob(status.jobId ? { id: status.jobId, status: status.status } : null)
        if (status.running) {
          setRebuilding(true)
          rebuildPollTimer.current = setTimeout(pollRebuildStatus, 1000)
        } else {
          setRebuilding(false)
          if (status.result) setRebuildResult(status.result)
        }
      })
      .catch(() => {})
  }, [])

  React.useEffect(() => {
    fetch('/api/library/rebuild/status')
      .then(r => r.json())
      .then(status => {
        if (status.running) {
          setRebuilding(true)
          setRebuildJob({ id: status.jobId, status: status.status })
          rebuildPollTimer.current = setTimeout(pollRebuildStatus, 1000)
        } else if (status.result) {
          setRebuildResult(status.result)
        }
      })
      .catch(() => {})
    return () => clearTimeout(rebuildPollTimer.current)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  const [toolStatus, setToolStatus] = React.useState(null)
  const recheckTimer = React.useRef(null)
  const [recomputingHealth, setRecomputingHealth] = React.useState(false)
  // "Same tag as…": { from } to merge a tag, { reset } to undo
  const [sameTag, setSameTag] = React.useState(null)
  const tagSettingsChanged = React.useRef(false)
  // Art types, integrity and album checks the health policy offers
  const [healthDefs, setHealthDefs] = React.useState(null)
  React.useEffect(() => {
    getJSON('/api/library/health-checks').then(setHealthDefs).catch(() => setHealthDefs(null))
  }, [])

  const recheckTools = React.useCallback(() => {
    fetch('/api/tools/status')
      .then(r => r.json())
      .then(setToolStatus)
      .catch(() => setToolStatus({}))
  }, [])

  const setBinAndCheck = key => value => {
    setBin(key)(value)
    setToolStatus(prev => prev ? { ...prev, [key]: null } : prev)
    clearTimeout(recheckTimer.current)
    recheckTimer.current = setTimeout(recheckTools, 700)
  }

  React.useEffect(() => {
    if (section !== "tools") return
    setToolStatus(null)
    fetch('/api/tools/status')
      .then(r => r.json())
      .then(setToolStatus)
      .catch(() => setToolStatus({}))
  }, [section])

  const rebuildLibrary = async () => {
    setRebuilding(true)
    setRebuildResult(null)
    try {
      const started = await sendJSON('/api/library/rebuild', 'POST')
      setRebuildJob(started?.jobId ? { id: started.jobId, status: 'running' } : null)
      pollRebuildStatus()
    } catch (e) {
      setRebuildResult({ error: errorMessage(e) })
      setRebuilding(false)
    }
  }

  const sections = [
    { id: "folders",    label: "Folders" },
    { id: "naming",     label: "Path & Naming" },
    { id: "mb",         label: "Web Services" },
    { id: "processing", label: "Processing" },
    { id: "tags",       label: "Tags" },
    { id: "tools",      label: "Backend Tools" },
    { id: "logging",    label: "Logging" },
    // Opens the event log page (/events) rather than a section here
    { id: "events",     label: "Events", path: "/events", marker: eventMarker },
  ]

  const placeholders = [...PATH_PLACEHOLDER_TAGS.map(t => t.placeholder), "%disc%", "%extension%"]

  const statusRight = saveState === "saving" ? "Saving…"
    : saveState === "saved"  ? "Saved ✓"
    : saveState === "error"  ? `Save failed: ${saveError ?? 'unknown error'}`
    : "Auto-saved"

  if (!config) return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", background: "var(--bg-0)" }}>
      <TopNav active="settings" pendingCount={0} onAddMusic={onAddMusic} />
      <div style={{ flex: 1, display: "flex", alignItems: "center", justifyContent: "center", color: "var(--ink-3)", fontSize: 13 }}>
        {saveState === "error"
          ? <span role="alert" style={{ color: "var(--pink)" }}>Could not load settings: {saveError}</span>
          : "Loading settings…"}
      </div>
      <StatusBar left="Section: settings" right={statusRight} />
    </div>
  )

  const exampleValues = { ...EXAMPLE_VALUES, ...(config.padTrackNumber ? {} : { "%tracknumber%": "3" }) }
  const examplePath = previewPath(config.pathTemplate, exampleValues)
  const exampleMultiDiscPath = previewPath(config.pathTemplate, { ...exampleValues, "%disc%": "2" })

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", background: "var(--bg-0)" }}>
      <TopNav active="settings" pendingCount={0} onAddMusic={onAddMusic} />

      <div style={{ display: "flex", flex: 1, minHeight: 0 }}>

        {/* Section nav — desktop sidebar or mobile full-screen list */}
        {(!isMobile || !mobileShowContent) && (
          <div style={isMobile
            ? { flex: 1, display: "flex", flexDirection: "column", background: "var(--bg-1)" }
            : { width: 220, flex: "0 0 220px", borderRight: "1.5px solid var(--line)", background: "var(--bg-1)", padding: "16px 0" }
          }>
            {!isMobile && <div className="label" style={{ padding: "0 16px 8px" }}>Settings</div>}
            {isMobile && <div style={{ padding: "14px 16px 6px", fontFamily: "var(--f-display)", fontSize: 13, letterSpacing: "0.06em", borderBottom: "1.5px solid var(--line)" }}>SETTINGS</div>}
            <div style={isMobile ? { flex: 1, overflowY: "auto" } : {}}>
              {sections.map(s => (
                <button type="button" key={s.id} aria-current={section === s.id && !isMobile && !s.path ? "true" : undefined} onClick={() => {
                  if (s.path) { navigate(s.path); return }
                  setSection(s.id); if (isMobile) setMobileShowContent(true)
                }} style={{
                  width: "100%", textAlign: "left", font: "inherit", borderTop: "none", borderRight: "none", borderRadius: 0,
                  padding: isMobile ? "14px 20px" : "8px 16px",
                  fontSize: 13, fontWeight: section === s.id && !isMobile ? 700 : 500,
                  background: section === s.id && !isMobile ? "color-mix(in oklch, var(--green) 12%, transparent)" : "transparent",
                  borderLeft: section === s.id && !isMobile ? "3px solid var(--green)" : "3px solid transparent",
                  borderBottom: isMobile ? "1px solid var(--line-soft)" : "none",
                  color: "var(--ink-2)",
                  cursor: "pointer",
                  display: "flex", alignItems: "center", justifyContent: "space-between",
                }}>
                  <span>{s.label}<Marker tone={s.marker} /></span>
                  {(isMobile || s.path) && <span aria-hidden="true" style={{ color: "var(--ink-4)", fontSize: 16 }}>›</span>}
                </button>
              ))}
            </div>
            {/* Phones have no status bar; the version shows here */}
            {isMobile && appVersion && (
              <div style={{ padding: "14px 20px", fontFamily: "var(--f-mono)", fontSize: 11, color: "var(--ink-3)" }}>Graffiti Tagger {appVersion}</div>
            )}
          </div>
        )}

        {/* Section content — desktop always, mobile only when showing content */}
        {(!isMobile || mobileShowContent) && (
        <div style={{ flex: 1, overflow: "auto", padding: isMobile ? "0" : "28px 36px" }}>
          {isMobile && (
            <button
              onClick={() => setMobileShowContent(false)}
              style={{
                display: "block", width: "100%", padding: "10px 16px", textAlign: "left",
                background: "var(--bg-1)", border: "none",
                borderBottom: "1.5px solid var(--line)",
                color: "var(--ink-2)", fontSize: 13, cursor: "pointer",
                flex: "0 0 auto",
              }}
            >← Settings</button>
          )}
          <div style={{ padding: isMobile ? "16px 14px" : "0" }}>
          <div style={{ marginBottom: 24 }}>
            <div className="label">Settings</div>
            <h1 style={{ margin: "4px 0 0", fontFamily: "var(--f-display)", fontSize: 32, lineHeight: 1 }}>
              {section === "folders"    && <>SET YOUR <span style={{ color: "var(--green)" }}>CRATES</span></>}
              {section === "naming"     && <>PATH <span style={{ color: "var(--cyan)" }}>STENCIL</span></>}
              {section === "mb"         && <>WEB <span style={{ color: "var(--pink)" }}>SERVICES</span></>}
              {section === "processing" && <>PROCESS<span style={{ color: "var(--yellow)" }}>ING</span></>}
              {section === "tags"       && <>TAG <span style={{ color: "var(--yellow)" }}>SETTINGS</span></>}
              {section === "tools"      && <>BACKEND <span style={{ color: "var(--cyan)" }}>TOOLS</span></>}
              {section === "logging"    && <>EVENT <span style={{ color: "var(--pink)" }}>LOG</span></>}
            </h1>
          </div>

          {section === "logging" && (
            <div style={{ maxWidth: isMobile ? '100%' : 720 }}>
              <SettingRow label="Log level" hint="Lowest level kept in the event log (Settings → Events). Info records imports, promotes and jobs; Debug adds every pipeline step and is meant for tracking down a problem.">
                <select className="field" aria-label="Log level" value={config.logLevel ?? "info"} onChange={e => set("logLevel")(e.target.value)}>
                  <option value="debug">Debug</option>
                  <option value="info">Info</option>
                  <option value="warn">Warning</option>
                  <option value="error">Error</option>
                </select>
              </SettingRow>
              <div style={{ fontSize: 12, color: "var(--ink-3)", marginTop: 12 }}>
                Events are kept for 30 days, up to the newest 50,000. They are also written to the container log (<code>docker logs</code>).
              </div>
            </div>
          )}

          {section === "folders" && (
            <div style={{ maxWidth: isMobile ? '100%' : 760 }}>
              <SettingRow label="Library folder" hint="Master collection. Promoted files live here.">
                <PathField value={config.libraryPath} onChange={set("libraryPath")} mode="dir" />
              </SettingRow>
              <SettingRow label="Inbox folder" hint="Staging area for incoming, unverified files.">
                <PathField value={config.inboxPath} onChange={set("inboxPath")} mode="dir" />
              </SettingRow>
              <SettingRow label="Watch folders" hint="Auto-process new files dropped in the inbox (including subfolders).">
                <Toggle on={config.watchFolders} onChange={set("watchFolders")} />
              </SettingRow>
              <SettingRow label="Watch interval" hint="How often the inbox is checked for new files (seconds, 5–3600).">
                <input
                  type="number" min={5} max={3600} step={5}
                  aria-label="Watch interval in seconds"
                  value={config.watchIntervalSec ?? 15}
                  onChange={e => set("watchIntervalSec")(Math.min(3600, Math.max(5, Number(e.target.value) || 15)))}
                  disabled={!config.watchFolders}
                  style={{ width: 90, minHeight: 24, fontFamily: "var(--f-mono)", fontSize: 13 }}
                />
              </SettingRow>
              <SettingRow
                label="Rebuild library"
                hint="Re-reads all tags from disk, including unchanged files, and drops tracks whose files are gone. Use this to fix duplicates or stale data."
                style={{ marginTop: 8 }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
                  <button className="btn" onClick={rebuildLibrary} disabled={rebuilding}>
                    {rebuilding ? "Rebuilding…" : "Rebuild now"}
                  </button>
                  {rebuilding && rebuildJob?.id && (
                    <CancelJobButton key={rebuildJob.id} jobId={rebuildJob.id} cancelling={rebuildJob.status === 'cancelling'} className="btn" />
                  )}
                  {rebuildResult && !rebuilding && (
                    <span style={{ fontSize: 12, color: rebuildResult.error ? "var(--pink)" : rebuildResult.cancelled ? "var(--yellow)" : "var(--green)" }}>
                      {rebuildResult.error
                        ? `Error: ${rebuildResult.error}`
                        : rebuildResult.cancelled
                        ? `${cancelledText({ done: rebuildResult.done, total: rebuildResult.total }, 'files')}. Folders read so far are updated; no tracks were dropped.`
                        : `Done — ${rebuildResult.added} added, ${rebuildResult.updated} re-read, ${rebuildResult.removed} removed in ${(rebuildResult.durationMs / 1000).toFixed(1)}s`}
                    </span>
                  )}
                </div>
              </SettingRow>
            </div>
          )}

          {section === "naming" && (
            <div style={{ maxWidth: isMobile ? '100%' : 820 }}>
              <SettingRow label="Path template" hint="Used when promoting from inbox or renaming from tags.">
                <input className="field path" aria-label="Path template" value={config.pathTemplate} onChange={e => set("pathTemplate")(e.target.value)} />
              </SettingRow>

              <div style={{ marginTop: 16, padding: 14, background: "var(--bg-2)", border: "1.5px solid var(--line)" }}>
                <div className="label">Live preview</div>
                <div className="path-text" style={{ color: "var(--ink-2)", marginTop: 6 }}>
                  {config.libraryPath}/<span style={{ color: "var(--green)" }}>{examplePath}</span>
                </div>
                {exampleMultiDiscPath !== examplePath && (
                  <div className="path-text" style={{ color: "var(--ink-2)", marginTop: 4 }}>
                    {config.libraryPath}/<span style={{ color: "var(--green)" }}>{exampleMultiDiscPath}</span>
                    <span style={{ color: "var(--ink-4)" }}> (disc 2 of a multi-disc release)</span>
                  </div>
                )}
              </div>
              <div style={{ marginTop: 8, fontSize: 12, color: "var(--ink-3)" }}>
                Square brackets mark an optional part, left out when any placeholder in it is empty: <code>[%disc%-]</code> adds
                {" "}<code>2-</code> only on multi-disc releases. Write <code>\[</code> or <code>\]</code> for a literal bracket.
              </div>

              <div style={{ marginTop: 22 }}>
                <div className="label" style={{ marginBottom: 8 }}>Available placeholders</div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                  {placeholders.map(p => (
                    <button type="button" key={p} aria-label={`Add ${p} to the template`} onClick={() => set("pathTemplate")(config.pathTemplate + p)} style={{
                      fontFamily: "var(--f-mono)", fontSize: 12,
                      padding: "4px 10px", background: "var(--bg-2)",
                      border: "1.5px solid var(--line)", color: "var(--cyan)",
                      cursor: "pointer",
                    }}>{p}</button>
                  ))}
                </div>
              </div>

              <SettingRow label="Lowercase extension" style={{ marginTop: 22 }} hint="e.g. .FLAC → .flac; when off, preserves the existing case.">
                <Toggle on={config.lowercaseExtension} onChange={set("lowercaseExtension")} />
              </SettingRow>
              <SettingRow label="Pad track number to 2 digits" hint="03 instead of 3">
                <Toggle on={config.padTrackNumber} onChange={set("padTrackNumber")} />
              </SettingRow>
            </div>
          )}

          {section === "mb" && (
            <div style={{ maxWidth: isMobile ? '100%' : 720 }}>

              {/* ── MusicBrainz ── */}
              <div style={{ marginBottom: 14 }}>
                <h2 style={{ margin: "0 0 4px", fontFamily: "var(--f-display)", fontSize: 18, fontWeight: 400, letterSpacing: "0.02em" }}>MUSICBRAINZ</h2>
                <div style={{ fontSize: 12, color: "var(--ink-3)" }}>Metadata database used for tag lookups and release enrichment.</div>
              </div>

              <div style={{ marginTop: 18, marginBottom: 12 }}>
                <div className="label">Account (optional)</div>
                <div style={{ fontSize: 12, color: "var(--ink-3)" }}>Required for accessing your MusicBrainz collections.</div>
              </div>

              <SettingRow label="Username">
                <input className="field" aria-label="MusicBrainz username" value={config.musicbrainz.username} onChange={e => setMb("username")(e.target.value)} />
              </SettingRow>
              <SettingRow label="Password">
                <SecretField type="password" mb={config.musicbrainz} field="password" onChange={setMbSecrets} />
              </SettingRow>

              {/* ── AcoustID ── */}
              <div style={{ marginTop: 32, paddingTop: 24, borderTop: "1px dashed var(--line)", marginBottom: 14 }}>
                <h2 style={{ margin: "0 0 4px", fontFamily: "var(--f-display)", fontSize: 18, fontWeight: 400, letterSpacing: "0.02em" }}>ACOUSTID</h2>
                <div style={{ fontSize: 12, color: "var(--ink-3)" }}>Audio fingerprinting service for identifying tracks by their sound. Fingerprinting uses a built-in app key — a personal key is only needed to submit fingerprints.</div>
              </div>

              <SettingRow
                label="User API key"
                hint={<>Optional — required to submit fingerprints. <a href="https://acoustid.org/api-key" target="_blank" rel="noreferrer" style={{ color: "var(--cyan)" }}>Register at acoustid.org</a></>}
              >
                <SecretField mb={config.musicbrainz} field="acoustidUserKey" onChange={setMbSecrets} placeholder="Leave blank if not submitting" />
              </SettingRow>

            </div>
          )}

          {section === "processing" && (
            <div style={{ maxWidth: isMobile ? '100%' : 720 }}>
              <div style={{ padding: "12px 14px", marginBottom: 18, background: "color-mix(in oklch, var(--yellow) 8%, transparent)", borderLeft: "3px solid var(--yellow)" }}>
                <div style={{ fontSize: 13, color: "var(--ink-2)" }}>
                  Controls how Graffiti Tagger identifies and prepares files when moving them from the Inbox to the Library.
                </div>
              </div>

              <SettingRow label="Auto-process after adding" hint="Whether the &quot;Auto-process after adding&quot; box in Add Music starts ticked. You can still change it there each time.">
                <Toggle on={config.autoProcess} onChange={set("autoProcess")} />
              </SettingRow>

              <SettingRow label="ReplayGain standard" hint="R128 (EBU −23 LUFS) is current best practice. Legacy uses the older −89 dB reference used by older players.">
                <div style={{ display: "flex", gap: 8 }}>
                  {["r128", "legacy"].map(opt => (
                    <button
                      key={opt}
                      aria-pressed={config.replaygainStandard === opt}
                      onClick={() => set("replaygainStandard")(opt)}
                      style={{
                        padding: "5px 16px", fontSize: 12, fontWeight: 700, letterSpacing: "0.04em",
                        background: config.replaygainStandard === opt ? "var(--green)" : "var(--bg-2)",
                        color: config.replaygainStandard === opt ? "oklch(0.15 0 0)" : "var(--ink-3)",
                        border: `1.5px solid ${config.replaygainStandard === opt ? "oklch(0.15 0 0)" : "var(--line)"}`,
                        cursor: "pointer",
                        boxShadow: config.replaygainStandard === opt ? "2px 2px 0 var(--pink)" : "none",
                      }}
                    >
                      {opt === "r128" ? "R128 (EBU)" : "Legacy"}
                    </button>
                  ))}
                </div>
              </SettingRow>

              <SettingRow label="AcoustID confidence threshold" hint="Matches above this are auto-applied. Below this threshold you'll be asked to confirm. Range: 0–1.">
                <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
                  <input
                    type="range" min={0} max={1} step={0.05}
                    aria-label="AcoustID confidence threshold"
                    value={config.acoustidConfidenceThreshold}
                    onChange={e => set("acoustidConfidenceThreshold")(Number(e.target.value))}
                    style={{ flex: 1, accentColor: "var(--cyan)" }}
                  />
                  <span style={{ fontFamily: "var(--f-mono)", fontSize: 13, color: "var(--cyan)", width: 36, textAlign: "right" }}>
                    {Math.round(config.acoustidConfidenceThreshold * 100)}%
                  </span>
                </div>
              </SettingRow>

              <div style={{ fontSize: 12, color: "var(--ink-3)", marginTop: 8 }}>
                Integrity checks on new files (full decode, fake lossless) are set in Settings → Tags → Checks.
              </div>
            </div>
          )}

          {section === "tags" && (
            <div style={{ maxWidth: isMobile ? '100%' : 820 }}>
              <TagManagerPanel />
              {sameTag && <SameTagDialog key={JSON.stringify(sameTag.reset ?? sameTag.from.key)} from={sameTag.from} reset={sameTag.reset} onClose={() => setSameTag(null)} />}
              <div style={{ padding: "10px 14px", marginBottom: 20, background: "color-mix(in oklch, var(--yellow) 8%, transparent)", borderLeft: "3px solid var(--yellow)", display: "flex", alignItems: "center", gap: 12 }}>
                <span style={{ fontSize: 13, color: "var(--ink-2)", flex: 1 }}>
                  Define which tags are required for a healthy track. Ignored tags are excluded from health scoring and can be stripped from library files on demand.
                </span>
                {recomputingHealth && <span style={{ fontSize: 12, color: "var(--ink-3)", flexShrink: 0 }}>Recalculating health scores…</span>}
              </div>

              {/* Art types: checked like tags, from the pictures in each file */}
              <div style={{ marginBottom: 24 }}>
                <div style={{ marginBottom: 6 }}>
                  <span style={{ fontFamily: "var(--f-display)", fontSize: 13, letterSpacing: "0.04em" }}>ARTWORK</span>
                  <span style={{ fontSize: 11, color: "var(--ink-4)", marginLeft: 8 }}>embedded pictures, by type. M4A files hold a front cover only.</span>
                </div>
                {(healthDefs?.art ?? [{ key: 'cover_art', label: 'Front cover', defaultPolicy: 'mandatory' }]).map(art => (
                  <div key={art.key} style={{ display: "flex", alignItems: "center", gap: 12, padding: "7px 0", borderBottom: "1px solid var(--line-soft)" }}>
                    <div style={{ flex: 1 }}>
                      <span style={{ fontSize: 13, fontWeight: 600 }}>{art.label}</span>
                      <span style={{ fontSize: 11, fontFamily: "var(--f-mono)", color: "var(--ink-4)", marginLeft: 8 }}>{art.key}</span>
                    </div>
                    <TagModeToggle
                      tagKey={art.key}
                      art
                      value={artPolicy(config.tagSettings, art)}
                      onChange={v => setTagSetting(art.key, v)}
                    />
                  </div>
                ))}
              </div>

              {/* Cover art: folder images and the Cover Art Archive */}
              <div style={{ marginBottom: 24 }}>
                <div style={{ marginBottom: 6 }}>
                  <span style={{ fontFamily: "var(--f-display)", fontSize: 13, letterSpacing: "0.04em" }}>COVER ART</span>
                </div>
                <SettingRow label="A folder image counts as front cover" hint="When on, a track without an embedded front cover passes the front cover check if its folder holds a cover image (cover, folder, front, album, the album's name, AlbumArt…; any case, any image format). Off: only embedded art counts.">
                  <Toggle on={config.folderImageCountsAsCover === true} onChange={v => { tagSettingsChanged.current = true; set("folderImageCountsAsCover")(v) }} />
                </SettingRow>
                <SettingRow label="Folder image name" hint="The name art is saved under in the album folder. The extension follows the image (cover.png for a PNG). Windows Explorer shows folder.jpg as the folder's picture. An existing image is never replaced without asking.">
                  <FolderArtName value={config.folderArtFileName ?? "cover.jpg"} onChange={set("folderArtFileName")} />
                </SettingRow>
                <SettingRow label="Also save art as a folder image" hint="Whether the art dialog's &quot;Also save as a folder image&quot; box starts ticked for Cover Art Archive images and uploads.">
                  <Toggle on={config.saveArtToFolder === true} onChange={set("saveArtToFolder")} />
                </SettingRow>
                <SettingRow label="Search online for cover art when the dialog opens" hint="When on, opening the art dialog searches every online source at once: the Cover Art Archive (by release ID, or by artist and album when the tracks have none) and Apple iTunes when it is on. Off: nothing is fetched until you tap Search online. Automatic art (accepting a match, Process, Refetch) uses exact matches only either way.">
                  <Toggle on={config.searchArtOnOpen !== false} onChange={set("searchArtOnOpen")} />
                </SettingRow>
                <SettingRow label="Add cover art when a match is accepted" hint="After you accept a release in a review (Process, Fix, Refetch), its front cover from the Cover Art Archive goes into the tracks that have none (with Apple iTunes on, also Apple's album with the same barcode; never one found by name). Matches accepted without review always get it.">
                  <Toggle on={config.fetchArtOnAccept !== false} onChange={set("fetchArtOnAccept")} />
                </SettingRow>
                <SettingRow label="Cover art size" hint="The size downloaded to embed, from the Cover Art Archive and Apple iTunes. 1200 px keeps files small; Original can be several MB per track.">
                  <select className="field" value={config.coverArtSize ?? "1200"} onChange={e => set("coverArtSize")(e.target.value)}>
                    <option value="1200">1200 px</option>
                    <option value="500">500 px</option>
                    <option value="original">Original</option>
                  </select>
                </SettingRow>
                <SettingRow label="Apple iTunes as an art source" hint="Adds covers from Apple's iTunes store to the art dialog. An album matched by its barcode is exact and can be added automatically when a match is accepted; albums found by artist and title are only offered for you to pick. Apple's terms cover promotional use; using covers in your own files is common but not explicitly allowed.">
                  <Toggle on={config.itunesArt === true} onChange={set("itunesArt")} />
                </SettingRow>
                {config.itunesArt === true && (
                  <SettingRow label="iTunes store country" hint="The store searched. Albums and artwork differ between stores.">
                    <select className="field" aria-label="iTunes store country" value={config.itunesCountry ?? "US"} onChange={e => set("itunesCountry")(e.target.value)}>
                      {ITUNES_COUNTRIES.map(([code, name]) => <option key={code} value={code}>{code} · {name}</option>)}
                    </select>
                  </SettingRow>
                )}
              </div>

              {/* Tag formats: which tag formats each kind of file holds */}
              <div style={{ marginBottom: 24 }}>
                <div style={{ marginBottom: 6 }}>
                  <span style={{ fontFamily: "var(--f-display)", fontSize: 13, letterSpacing: "0.04em" }}>TAG FORMATS</span>
                  <span style={{ fontSize: 11, color: "var(--ink-4)", marginLeft: 8 }}>the &quot;Tag formats&quot; check flags files that differ; its fix converts them, after a preview</span>
                </div>
                {TAG_FORMAT_SETTINGS.map(setting => {
                  const value = tagFormatValue(config.tagFormats, setting.path)
                  return (
                    <SettingRow key={setting.path} label={setting.label} hint={setting.hint}>
                      <select className="field" aria-label={setting.label} value={String(value)}
                        onChange={e => setTagFormat(setting.path, setting.options.find(o => String(o.value) === e.target.value)?.value ?? e.target.value)}>
                        {setting.options.map(o => <option key={String(o.value)} value={String(o.value)}>{o.label}</option>)}
                      </select>
                    </SettingRow>
                  )
                })}
              </div>

              {/* Integrity and album checks */}
              {healthDefs && (
                <div style={{ marginBottom: 24 }}>
                  <div style={{ marginBottom: 6 }}>
                    <span style={{ fontFamily: "var(--f-display)", fontSize: 13, letterSpacing: "0.04em" }}>CHECKS</span>
                  </div>
                  <div style={{ fontSize: 12, color: "var(--ink-3)", margin: "0 0 8px" }}>
                    Integrity checks look at the audio and structure of each file. Each says what it costs. Fast ones run during scans;
                    slow and network ones run on new inbox files or only when you start them on Health, never on the library on their own.
                    Errors and warnings lower the health score; info checks are shown on Health but not scored.
                  </div>
                  {healthDefs.integrity.map(check => (
                    <SettingRow key={check.id} label={check.label} hint={<>
                      {check.description}
                      <span style={{ display: "block", marginTop: 6 }}><CostBadge cost={check.cost} />{check.severity === 'info' && <span style={{ marginLeft: 8 }}>Info: shown, not scored</span>}</span>
                    </>}>
                      <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
                        <Toggle on={checkSettings(config.healthChecks, 'integrity', check).enabled} onChange={on => setHealthCheck('integrity', check.id, { enabled: on })} />
                        {check.params.map(param => (
                          <label key={param.key} style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, color: "var(--ink-3)" }}>
                            {param.label}
                            <input
                              type="number"
                              className="field"
                              min={param.min}
                              style={{ width: 80 }}
                              value={checkSettings(config.healthChecks, 'integrity', check)[param.key]}
                              onChange={e => {
                                const n = Number(e.target.value)
                                if (e.target.value !== '' && Number.isFinite(n) && (param.min === undefined || n >= param.min)) setHealthCheck('integrity', check.id, { [param.key]: n })
                              }}
                            />
                          </label>
                        ))}
                      </div>
                    </SettingRow>
                  ))}
                  {healthDefs.album.map(check => (
                    <React.Fragment key={check.id}>
                      <SettingRow label={check.label} hint={<>
                        {check.description}
                        {check.cost && <span style={{ display: "block", marginTop: 6 }}><CostBadge cost={check.cost} /></span>}
                      </>}>
                        <Toggle on={checkSettings(config.healthChecks, 'album', check).enabled} onChange={on => setHealthCheck('album', check.id, { enabled: on })} />
                      </SettingRow>
                      {check.id === 'duplicate_tracks' && (
                        <SettingRow label="Duplicates holding folder" hint="Where the copies you don't keep are moved, inside the library; they keep their path under it. It starts with a dot so scans skip it. A name already taken there gets a number: nothing is replaced.">
                          <input
                            type="text"
                            className="field"
                            aria-label="Duplicates holding folder"
                            style={{ width: 240 }}
                            value={config.duplicatesFolder ?? ".graffiti-duplicates"}
                            onChange={e => set("duplicatesFolder")(e.target.value)}
                          />
                        </SettingRow>
                      )}
                    </React.Fragment>
                  ))}
                </div>
              )}

              {/* All tag groups */}
              {TAG_GROUPS.map(group => {
                const tags = TAGS_BY_GROUP[group.key] ?? []
                if (tags.length === 0) return null
                const hasShortcuts = ['replaygain', 'musicbrainz', 'acoustid'].includes(group.key)
                const rows = tags.map(tag => (
                  <div key={tag.key} style={{ display: "flex", alignItems: "center", gap: 12, padding: "7px 0", borderBottom: "1px solid var(--line-soft)" }}>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <TagLabel tag={tag} />
                      <span style={{ fontSize: 11, fontFamily: "var(--f-mono)", color: "var(--ink-4)", marginLeft: 8, overflowWrap: "anywhere" }}>{tag.key}</span>
                      {tag.readOnly && (
                        <span style={{ fontSize: 10, color: "var(--ink-4)", marginLeft: 8, border: "1px solid var(--line)", padding: "1px 5px" }}>read-only</span>
                      )}
                      {tag.mergedInto ? (
                        <>
                          <span style={{ fontSize: 11, color: "var(--ink-3)", marginLeft: 8 }}>Merged into {TAG_BY_KEY[tag.mergedInto]?.label ?? tag.mergedInto}</span>
                          <button type="button" className="text-btn" style={{ fontSize: 11, color: "var(--cyan)", marginLeft: 8 }} aria-label={`Unmerge ${tag.label}`} onClick={() => setSameTag({ reset: { mergedFrom: tag.key } })}>Unmerge</button>
                        </>
                      ) : canMergeFrom(tag) && tag.formatKeys && (
                        <button type="button" className="text-btn" style={{ fontSize: 11, color: "var(--cyan)", marginLeft: 8 }} aria-label={`${tag.label}: same tag as…`} onClick={() => setSameTag({ from: tag })}>Same tag as…</button>
                      )}
                      {hasMappedKeys(tag) && (
                        <button type="button" className="text-btn" style={{ fontSize: 11, color: "var(--cyan)", marginLeft: 8 }} aria-label={`Reset the names of ${tag.label} in files`} title="Names in files chosen in Settings; reset them to the built-in ones" onClick={() => setSameTag({ reset: { key: tag.key } })}>Reset names</button>
                      )}
                    </div>
                    <TagModeToggle
                      tagKey={tag.key}
                      value={config.tagSettings?.[tag.key] ?? (tag.readOnly ? 'ignored' : 'optional')}
                      onChange={v => setTagSetting(tag.key, v)}
                      readOnly={tag.readOnly}
                    />
                  </div>
                ))
                // Tags found in files under names of their own: often many, so collapsed
                if (group.key === 'other') {
                  return (
                    <details key={group.key} style={{ marginBottom: 24 }}>
                      <summary style={{ cursor: "pointer", marginBottom: 6 }}>
                        <span style={{ fontFamily: "var(--f-display)", fontSize: 13, letterSpacing: "0.04em" }}>{group.label.toUpperCase()}</span>
                        <span style={{ fontSize: 11, color: "var(--ink-4)", marginLeft: 8 }}>{tags.length} tag{tags.length !== 1 ? 's' : ''} found in files</span>
                      </summary>
                      {rows}
                    </details>
                  )
                }
                return (
                  <div key={group.key} style={{ marginBottom: 24 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 6 }}>
                      <span style={{ fontFamily: "var(--f-display)", fontSize: 13, letterSpacing: "0.04em" }}>{group.label.toUpperCase()}</span>
                      {hasShortcuts && (
                        <div style={{ display: "flex", gap: 6, marginLeft: 8 }}>
                          <button className="btn ghost" onClick={() => setGroupTagSettings(group.key, 'optional')} style={{ padding: "1px 8px", fontSize: 10 }}>All Optional</button>
                          <button className="btn ghost" onClick={() => setGroupTagSettings(group.key, 'ignored')} style={{ padding: "1px 8px", fontSize: 10 }}>Ignore all</button>
                        </div>
                      )}
                    </div>
                    {rows}
                  </div>
                )
              })}

              {/* Removing ignored tags from files is a Health tool */}
              <div style={{ marginTop: 8, fontSize: 12, color: "var(--ink-3)" }}>
                To delete tags set to Ignored from your files, use Remove ignored tags in <Link to="/health">Health → Tools</Link>.
              </div>

              <div style={{ height: 40 }} />
            </div>
          )}

          {section === "tools" && (
            <div style={{ maxWidth: isMobile ? '100%' : 720 }}>
              <div style={{ fontSize: 13, color: "var(--ink-3)", marginBottom: 16 }}>Graffiti Tagger wraps these CLI tools. Configure the path if the binary isn't on your PATH.</div>
              <SettingRow label="Batch FLAC reads" hint="One metaflac call per album directory instead of one per file. Faster for large libraries; disable to diagnose tag-parsing issues.">
                <Toggle on={config.batchFlac} onChange={set("batchFlac")} />
              </SettingRow>
              <div style={{ marginTop: 20, marginBottom: 8 }} />
              {TOOLS.map(({ key, label, desc }) => {
                const status = toolStatus?.[key]
                const ok = status?.ok ?? null
                const ver = status?.version ?? null
                return (
                  // Phones: name, version and status dot on one line, the path field full width below
                  <div key={key} style={{ display: "grid", gridTemplateColumns: isMobile ? "minmax(0, 1fr) minmax(0, auto) 10px" : "150px minmax(0, 1fr) 90px 30px", gridTemplateAreas: isMobile ? '"name ver dot" "path path path"' : '"name path ver dot"', gap: isMobile ? "8px 12px" : 14, alignItems: "center", padding: "10px 0", borderBottom: "1px solid var(--line-soft)" }}>
                    <div style={{ gridArea: "name", minWidth: 0 }}>
                      <div style={{ fontWeight: 700, fontSize: 13 }}>{label}</div>
                      <div style={{ fontSize: 11, color: "var(--ink-3)" }}>{desc}</div>
                    </div>
                    <div style={{ gridArea: "path", minWidth: 0 }}>
                      <PathField value={config.bins[key]} onChange={setBinAndCheck(key)} mode="file" />
                    </div>
                    <div style={{ gridArea: "ver", minWidth: 0, overflowWrap: "anywhere", fontSize: 12, color: ok === null ? "var(--ink-4)" : ok ? "var(--green)" : "var(--ink-4)", fontFamily: "var(--f-mono)" }}>
                      {ok === null ? "…" : ok ? `v${ver}` : "missing"}
                    </div>
                    <span style={{ gridArea: "dot", width: 10, height: 10, borderRadius: "50%", background: ok === null ? "var(--bg-3)" : ok ? "var(--green)" : "var(--pink)", display: "block", margin: "0 auto" }} />
                  </div>
                )
              })}
            </div>
          )}

          <div style={{ height: 60 }} />
          </div>
        </div>
        )}
      </div>

      <StatusBar left={`Section: ${section}`} right={statusRight} />
    </div>
  )
}

export default SettingsView
