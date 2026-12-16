import { useEffect, useState } from 'react'
import type { FormEvent } from 'react'

type UpcomingMeeting = { id: string; title: string; startTime: string; endTime: string; meetUrl: string }
type Calendar = { meetings: UpcomingMeeting[]; lookaheadDays: number; reminderMinutes: number }

async function calendarRequest(path: string, signal?: AbortSignal, csrf?: string, body?: unknown): Promise<Calendar> {
  const response = await fetch(path, { credentials: 'same-origin', signal, ...(body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf ?? '' }, body: JSON.stringify(body) }) })
  if (!response.ok) {
    let message = `Calendar request failed (${response.status})`
    try { const value = await response.json() as { error?: string }; if (value.error) message = value.error } catch { /* Preserve a useful error for non-JSON responses. */ }
    throw new Error(message)
  }
  return response.json() as Promise<Calendar>
}

export function UpcomingMeetings({ connected, editable, owner, csrf, revision, onSelect }: { connected: boolean; editable: boolean; owner: boolean; csrf: string; revision: number; onSelect: (id: string) => void }) {
  const [calendar, setCalendar] = useState<Calendar | null>(null)
  const [days, setDays] = useState(30)
  const [minutes, setMinutes] = useState(10)
  const [now, setNow] = useState(Date.now())
  const [refresh, setRefresh] = useState(0)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [saving, setSaving] = useState(false)
  const [preferencesOpen, setPreferencesOpen] = useState(false)
  const [rsvp, setRsvp] = useState<{ enabled: boolean; writePermissionGranted: boolean; version: string | null } | null>(null)
  const [rsvpError, setRsvpError] = useState('')
  const [rsvpSaving, setRsvpSaving] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    setRsvp(null); setRsvpError('')
    fetch('/api/calendar/rsvp', { credentials: 'same-origin', signal: controller.signal }).then(async response => {
      if (!response.ok) throw new Error(`RSVP settings unavailable (${response.status}).`)
      return response.json() as Promise<{ enabled: boolean; writePermissionGranted: boolean; version: string | null }>
    }).then(value => { if (!controller.signal.aborted) setRsvp(value) }).catch(error => { if (!controller.signal.aborted) setRsvpError(error instanceof Error ? error.message : 'RSVP settings unavailable.') })
    return () => controller.abort()
  }, [revision, connected])
  const saveRsvp = async (enabled: boolean) => {
    setRsvpSaving(true); setRsvpError('')
    try {
      const response = await fetch('/api/calendar/rsvp', { method: 'PUT', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf }, body: JSON.stringify({ enabled }) })
      if (!response.ok) {
        if (response.status === 409) throw new Error('Reconnect Google Calendar with RSVP permission before enabling automatic acceptance.')
        throw new Error(`RSVP settings could not be saved (${response.status}).`)
      }
      setRsvp(await response.json() as { enabled: boolean; writePermissionGranted: boolean; version: string | null })
    } catch (error) { setRsvpError(error instanceof Error ? error.message : 'RSVP settings could not be saved.') }
    finally { setRsvpSaving(false) }
  }
  useEffect(() => {
    const controller = new AbortController()
    setError('')
    calendarRequest('/api/calendar/upcoming', controller.signal).then(value => {
      if (controller.signal.aborted) return
      setCalendar(value); setDays(value.lookaheadDays); setMinutes(value.reminderMinutes)
    }).catch(error => { if (!controller.signal.aborted) setError(error instanceof Error ? error.message : 'Upcoming meetings could not be loaded.') })
    return () => controller.abort()
  }, [revision, refresh, connected])
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 15_000)
    return () => window.clearInterval(timer)
  }, [])
  const meetings = connected ? calendar?.meetings.filter(meeting => Date.parse(meeting.startTime) >= now) ?? [] : []
  const soon = calendar && calendar.reminderMinutes > 0 ? meetings.filter(meeting => Date.parse(meeting.startTime) - now <= calendar.reminderMinutes * 60_000) : []
  const save = async (event: FormEvent) => {
    event.preventDefault()
    if (saving) return
    setSaving(true); setError(''); setNotice('')
    try {
      await calendarRequest('/api/calendar/settings', undefined, csrf, { lookaheadDays: days, reminderMinutes: minutes })
      setNotice('Calendar preferences saved. Sync calendar to fetch the selected window.'); setRefresh(value => value + 1)
    } catch (error) { setError(error instanceof Error ? error.message : 'Calendar preferences could not be saved.') }
    finally { setSaving(false) }
  }
  return <section className="upcoming" aria-labelledby="upcoming-title">
    <div className="upcoming-heading"><div><h2 id="upcoming-title">Upcoming Google Meet meetings</h2><p>From the connected primary calendar. Sync calendar to check for new, moved or cancelled meetings.</p></div><button className="button small secondary" onClick={() => setRefresh(value => value + 1)}>Refresh list</button></div>
    {error && <p className="message error" role="alert">{error}</p>}
    {notice && <p className="message success" role="status">{notice}</p>}
    {soon.length > 0 && <p className="calendar-reminder" role="status">Starting soon: {soon.map(meeting => meeting.title).join(', ')}. Check participant consent before preparing a recording.</p>}
    {!connected ? <p className="helper">Connect Google Calendar to detect upcoming meetings.</p> : !calendar ? <p className="helper">{error ? 'Upcoming meetings unavailable.' : 'Loading upcoming meetings…'}</p> : meetings.length === 0 ? <p className="helper">No upcoming Google Meet meetings in the next {calendar.lookaheadDays} days. Sync calendar to check again.</p> : <ul className="upcoming-list">{meetings.map(meeting => { const start = new Date(meeting.startTime); return <li key={meeting.id}><div><span className="upcoming-when" aria-hidden="true"><span className="u-month">{start.toLocaleString(undefined, { month: 'short' })}</span><span className="u-day">{start.getDate()}</span></span><div><strong>{meeting.title}</strong><time dateTime={meeting.startTime}>{start.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' })}</time></div></div><button className="button small secondary" onClick={() => onSelect(meeting.id)} aria-label={`Review ${meeting.title}`}>Review meeting</button></li> })}</ul>}
    <div className="calendar-preferences"><button className="link-button" aria-expanded={preferencesOpen} aria-controls="calendar-preferences-form" onClick={() => setPreferencesOpen(value => !value)}>Calendar preferences</button><form id="calendar-preferences-form" hidden={!preferencesOpen} onSubmit={save}><label className="field"><span>Look ahead (days)</span><input type="number" min={1} max={90} step={1} required disabled={!editable || saving || !calendar} value={days} onChange={event => setDays(event.target.valueAsNumber)} /></label><label className="field"><span>In-app reminder (minutes before)</span><input type="number" min={0} max={60} step={1} required disabled={!editable || saving || !calendar} value={minutes} onChange={event => setMinutes(event.target.valueAsNumber)} /><small>0 disables reminders. Reminders appear only while this page is open.</small></label>{editable ? <button className="button secondary" disabled={saving || !calendar}>{saving ? 'Saving…' : 'Save calendar preferences'}</button> : <p className="helper">Only workspace owners and admins can change these preferences.</p>}</form></div>
    <div className="calendar-rsvp"><h3>Automatic invitation acceptance</h3><p className="helper">Accepts invitations only for the connected Google Calendar account itself. This does not accept for the bot or other accounts, join meetings, or start recording.</p>{rsvpError && <p className="message error" role="alert">{rsvpError}</p>}{rsvp ? <><label className="override-toggle"><input type="checkbox" checked={rsvp.enabled} disabled={!owner || rsvpSaving} onChange={event => void saveRsvp(event.target.checked)} /> Automatically accept invitations, including meetings without a video link</label><p className="helper">{rsvp.enabled ? 'Automatic acceptance is enabled.' : 'Automatic acceptance is off.'} {rsvp.writePermissionGranted ? 'RSVP write permission granted.' : 'RSVP write permission not granted. Reconnect is needed to enable.'}</p>{owner && !rsvp.writePermissionGranted && <a className="text-link" href="/auth/google/start?purpose=calendar_rsvp">Reconnect Google Calendar for RSVP permission ↗</a>}{!owner && <p className="helper">Only the workspace owner can change automatic acceptance.</p>}</> : <p className="helper">{rsvpError ? 'RSVP settings unavailable.' : 'Loading RSVP settings…'}</p>}</div>
    <p className="helper">Detection does not join meetings or start recording. Cancelled events, declined invitations and all-day events are not listed.</p>
  </section>
}
