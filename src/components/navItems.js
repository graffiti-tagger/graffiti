// Main nav items. The event log lives under Settings: while it is open
// ("events"), Settings stays highlighted. The marker for new warnings and
// errors sits on Settings, and is hidden while the log itself is open.
export function navItems(active, eventMarker) {
  const settingsActive = active === 'settings' || active === 'events'
  return [
    { id: 'dashboard', label: 'Dashboard', path: '/dashboard' },
    { id: 'tree',      label: 'Library',   path: '/tree' },
    { id: 'grid',      label: 'Grid',      path: '/grid' },
    { id: 'settings',  label: 'Settings',  path: '/settings', marker: active === 'events' ? null : eventMarker },
  ].map(it => ({ ...it, active: it.id === 'settings' ? settingsActive : it.id === active }))
}
