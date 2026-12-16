// Small stroke icon set rendered inline; decorative, always aria-hidden where used.
const base = { width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const }

export function IconMeetings() {
  return <svg {...base}><rect x="2" y="3" width="12" height="11" rx="2" /><path d="M2 6.5h12M5.5 1.5v3M10.5 1.5v3" /></svg>
}
export function IconSettings() {
  return <svg {...base}><path d="M2 5h5M10.5 5H14M2 11h3.5M9 11h5" /><circle cx="8.5" cy="5" r="1.8" /><circle cx="7" cy="11" r="1.8" /></svg>
}
export function IconConnections() {
  return <svg {...base}><path d="M6.5 9.5l3-3" /><path d="M8.7 4.2l1.1-1.1a2.3 2.3 0 013.2 3.2l-1.1 1.1M7.3 11.8l-1.1 1.1a2.3 2.3 0 01-3.2-3.2l1.1-1.1" /></svg>
}
export function IconWorkspace() {
  return <svg {...base}><circle cx="5.5" cy="5.5" r="2" /><path d="M1.8 13c.4-2.2 1.9-3.5 3.7-3.5s3.3 1.3 3.7 3.5" /><circle cx="11.5" cy="6.5" r="1.6" /><path d="M10.5 9.6c1.9-.4 3.5.8 3.8 2.9" /></svg>
}
export function IconRefresh() {
  return <svg {...base}><path d="M13.5 8a5.5 5.5 0 11-1.6-3.9" /><path d="M13.7 1.8v2.7H11" /></svg>
}
export function IconSearch() {
  return <svg {...base}><circle cx="7" cy="7" r="4.4" /><path d="M10.4 10.4L14 14" /></svg>
}
export function IconEmptyMark() {
  return <svg width="22" height="22" viewBox="0 0 22 22" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"><path d="M11 3v16M4.2 6.5l13.6 9M17.8 6.5l-13.6 9" /></svg>
}
export function IconCheck() {
  return <svg width="13" height="13" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M2.5 7.5l3 3 6-6.5" /></svg>
}
export function IconAlert() {
  return <svg width="13" height="13" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round"><path d="M7 1.8L13 12H1z" /><path d="M7 5.5v3M7 10.4v.1" /></svg>
}
export function IconBan() {
  return <svg width="13" height="13" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.4"><circle cx="7" cy="7" r="5.2" /><path d="M3.4 3.4l7.2 7.2" /></svg>
}
