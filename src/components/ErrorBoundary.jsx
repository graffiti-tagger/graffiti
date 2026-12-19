import React from 'react'

// Catches render errors in one page so the rest of the app keeps working.
export default class ErrorBoundary extends React.Component {
  constructor(props) {
    super(props)
    this.state = { error: null }
  }

  static getDerivedStateFromError(error) {
    return { error }
  }

  componentDidCatch(error, info) {
    console.error('Page crashed:', error, info?.componentStack)
  }

  render() {
    const { error } = this.state
    if (!error) return this.props.children
    return (
      <div role="alert" style={{ padding: 32, maxWidth: 640, color: 'var(--ink)' }}>
        <h2 style={{ marginTop: 0 }}>Something went wrong on this page</h2>
        <pre style={{ whiteSpace: 'pre-wrap', fontSize: 13, color: 'var(--ink-2)' }}>
          {error?.message || String(error)}
        </pre>
        <button className="btn" onClick={() => window.location.reload()}>Reload</button>
      </div>
    )
  }
}
