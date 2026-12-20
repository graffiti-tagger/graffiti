// Main nav items. The event log lives under Settings: while it is open
// ("events"), Settings stays highlighted. The marker for new warnings and
// errors sits on Settings, and is hidden while the log itself is open.
// Health carries a badge (shown as a yellow dot): the number of albums with issues.
export function navItems(active, eventMarker, healthCount) {
  const settingsActive = active === 'settings' || active === 'events'
  return [
    { id: 'dashboard', label: 'Dashboard', path: '/dashboard' },
    { id: 'tree',      label: 'Library',   path: '/tree' },
    { id: 'grid',      label: 'Grid',      path: '/grid' },
    { id: 'health',    label: 'Health',    path: '/health', badge: healthCount > 0 ? healthCount : null },
    { id: 'settings',  label: 'Settings',  path: '/settings', marker: active === 'events' ? null : eventMarker },
  ].map(it => ({ ...it, active: it.id === 'settings' ? settingsActive : it.id === active }))
}

const PATH_IDS = { '/dashboard': 'dashboard', '/tree': 'tree', '/grid': 'grid', '/health': 'health', '/settings': 'settings', '/events': 'events' }

/** The `active` value for navItems on this path, or null. */
export function activeNavId(pathname) {
  return PATH_IDS[pathname] ?? null
}
