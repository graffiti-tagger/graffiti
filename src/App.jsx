import React from 'react'
import { Routes, Route, Navigate, useLocation } from 'react-router-dom'
import DashboardView from './views/DashboardView.jsx'
import LibraryTree from './views/LibraryTree.jsx'
import LibraryGrid from './views/LibraryGrid.jsx'
import SettingsView from './views/SettingsView.jsx'
import AddMusicDialog from './components/AddMusicDialog.jsx'
import { ToastHost } from './components/Toast.jsx'
import ErrorBoundary from './components/ErrorBoundary.jsx'
import { hydrateTagSchema } from './data/tags.js'
import { hydrateId3Genres } from './data/id3genres.js'
import EventsView from './views/EventsView.jsx'
import HealthView from './views/HealthView.jsx'
import { BottomTabBar } from './components/shell.jsx'
import { activeNavId } from './components/navItems.js'
import { useIsMobile } from './hooks/useBreakpoint.js'

export default function App() {
  const [addMusicOpen, setAddMusicOpen] = React.useState(false)
  const location = useLocation()
  const isMobile = useIsMobile()

  const openAddMusic = () => setAddMusicOpen(true)

  React.useEffect(() => {
    if (typeof fetch !== 'function') return
    fetch('/api/tags/schema')
      .then(r => (r.ok ? r.json() : null))
      .then(data => {
        if (!data) return
        hydrateTagSchema(data)
        if (Array.isArray(data.vocabularies?.id3_genre)) {
          hydrateId3Genres(data.vocabularies.id3_genre)
        }
      })
      .catch(() => {})
  }, [])

  return (
    <>
      <ToastHost />
      {/* Keyed by path so each page gets its own boundary and a crash clears on navigation. */}
      {/* Phones: the main nav is a tab bar under every page */}
      <div style={{ height: '100%', display: 'flex', flexDirection: 'column' }}>
      <main style={{ flex: 1, minHeight: 0 }}>
      <ErrorBoundary key={location.pathname}>
      <Routes>
        <Route path="/" element={<Navigate to="/dashboard" replace />} />
        <Route path="/dashboard" element={<DashboardView onAddMusic={openAddMusic} />} />
        <Route path="/tree" element={<LibraryTree onAddMusic={openAddMusic} />} />
        <Route path="/grid" element={<LibraryGrid onAddMusic={openAddMusic} />} />
        <Route path="/health" element={<HealthView onAddMusic={openAddMusic} />} />
        <Route path="/events" element={<EventsView onAddMusic={openAddMusic} />} />
        <Route path="/settings" element={<SettingsView onAddMusic={openAddMusic} />} />
        <Route path="*" element={<Navigate to="/dashboard" replace />} />
      </Routes>
      </ErrorBoundary>
      </main>
      {isMobile && <BottomTabBar active={activeNavId(location.pathname)} />}
      </div>
      {addMusicOpen && <AddMusicDialog onClose={() => setAddMusicOpen(false)} />}
    </>
  )
}
