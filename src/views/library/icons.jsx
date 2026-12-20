const svg = { fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true, style: { flex: 'none' } }

export const BackIcon = ({ size = 18 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" {...svg}><path d="M15 6l-6 6 6 6" /></svg>
)

/** Down when open, right when closed. */
export const ChevronIcon = ({ open, size = 14 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" {...svg}><path d={open ? 'M6 9l6 6 6-6' : 'M9 6l6 6-6 6'} /></svg>
)

export const SearchIcon = ({ size = 16 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" {...svg}><circle cx="11" cy="11" r="7" /><path d="M20 20l-4-4" /></svg>
)
