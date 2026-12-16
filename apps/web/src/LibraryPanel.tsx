import { useEffect, useRef, useState } from 'react'
import { IconSearch } from './icons'

type Meeting = { id: string; title: string; startTime: string | null; status: string; calendarStatus: string | null; rescheduled: boolean }
type Page = { meetings: Meeting[]; nextCursor: string | null }

function date(value: string | null) {
  if (!value) return 'Date unavailable'
  const d = new Date(value)
  return Number.isNaN(d.getTime()) ? value : d.toLocaleString(undefined, { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' })
}

export function LibraryPanel({ workspaceId, revision, selected, onSelect }: { workspaceId: string; revision: number; selected: string | null; onSelect: (id: string) => void }) {
  const [query, setQuery] = useState('')
  const [meetings, setMeetings] = useState<Meeting[]>([])
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const generation = useRef(0)
  const controller = useRef<AbortController | null>(null)
  const load = async (cursor: string | null, append: boolean, current: number) => {
    controller.current?.abort()
    const request = new AbortController()
    controller.current = request
    setLoading(true); setError('')
    const params = new URLSearchParams({ q: query, limit: '25' })
    if (cursor) params.set('cursor', cursor)
    try {
      const response = await fetch(`/api/meetings?${params}`, { credentials: 'same-origin', signal: request.signal })
      if (!response.ok) throw new Error(`Could not load meetings (${response.status}).`)
      const page = await response.json() as Page
      if (request.signal.aborted || generation.current !== current) return
      setMeetings(previous => append ? [...previous, ...page.meetings] : page.meetings)
      setNextCursor(page.nextCursor)
    } catch (e) {
      if (!request.signal.aborted && generation.current === current) setError(e instanceof Error ? e.message : 'Could not load meetings.')
    } finally {
      if (!request.signal.aborted && generation.current === current) setLoading(false)
    }
  }
  useEffect(() => {
    const current = ++generation.current
    setMeetings([]); setNextCursor(null)
    void load(null, false, current)
    return () => { generation.current++; controller.current?.abort() }
  }, [workspaceId, revision, query])
  return <section className="meeting-list" aria-label="Meeting list"><div className="section-cap"><span>Meeting history</span></div><div className="library-search"><label className="field"><span>Search meeting titles</span><span className="search-wrap"><span className="search-icon" aria-hidden="true"><IconSearch /></span><input type="search" value={query} onChange={e => setQuery(e.target.value)} /></span></label></div>{error && <p className="library-message" role="alert">{error}</p>}{!loading && !error && meetings.length === 0 && <div className="empty-list"><strong>No meetings found</strong><p>Try another title or sync your calendar.</p></div>}{meetings.map(meeting => <button key={meeting.id} className={`meeting-row ${selected === meeting.id ? 'selected' : ''}`} aria-current={selected === meeting.id ? 'true' : undefined} onClick={() => onSelect(meeting.id)}><span className="meeting-date">{date(meeting.startTime)}</span><strong>{meeting.title || 'Untitled meeting'}</strong><span className={`meeting-status ${/^(cancelled|declined)$/.test(meeting.calendarStatus ?? meeting.status) ? 'is-cancelled' : ''}`}><i />{meeting.calendarStatus ?? meeting.status}{meeting.rescheduled ? ' · Rescheduled' : ''}</span></button>)}<div className="library-footer">{loading && <p role="status">Loading meetings…</p>}{nextCursor && <button className="button small secondary" disabled={loading} onClick={() => void load(nextCursor, true, generation.current)}>Load more</button>}</div></section>
}
