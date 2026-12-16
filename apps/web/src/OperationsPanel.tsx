import { useEffect, useState } from 'react'

type Limits = { capture_seconds: number; transcription_seconds: number; summary_requests: number; assistant_requests: number }
type Health = { limits: Limits; used: Limits; pendingJobs: number; failedJobs: number; pendingDeletions: number }
type Failure = { meetingId: string; generation: number; code: string; attempts: number; recordedAt: number; title: string | null }
type AuditEvent = { id: string; action: string; meetingId: string | null; actorEmail: string; createdAt: number }
const fields: { key: keyof Limits; label: string; unit: string }[] = [
  { key: 'capture_seconds', label: 'Capture', unit: 'seconds' },
  { key: 'transcription_seconds', label: 'Transcription', unit: 'seconds' },
  { key: 'summary_requests', label: 'Summary', unit: 'requests' },
  { key: 'assistant_requests', label: 'Assistant', unit: 'requests' },
]
const actionLabels: Record<string, string> = {
  capture_scheduled: 'Capture scheduled',
  capture_cancelled: 'Capture cancelled',
  meeting_deleted: 'Meeting deleted',
  settings_changed: 'Settings changed',
  tool_approved: 'Assistant tools approved',
  processing_retried: 'Processing retried',
  notes_revised: 'Notes revised',
  usage_limits_changed: 'Usage limits changed',
}

export function OperationsPanel({ csrf, editable }: { csrf: string; editable: boolean }) {
  const [health, setHealth] = useState<Health | null>(null)
  const [failures, setFailures] = useState<Failure[]>([])
  const [audit, setAudit] = useState<AuditEvent[]>([])
  const [draft, setDraft] = useState<Record<keyof Limits, string> | null>(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [working, setWorking] = useState('')
  const load = async (signal?: AbortSignal) => {
    try {
      const [healthResponse, failuresResponse, auditResponse] = await Promise.all([
        fetch('/api/operations', { credentials: 'same-origin', signal }),
        fetch('/api/operations/failures', { credentials: 'same-origin', signal }),
        fetch('/api/operations/audit', { credentials: 'same-origin', signal }),
      ])
      if (!healthResponse.ok) throw new Error(`Operations unavailable (${healthResponse.status}).`)
      if (!failuresResponse.ok) throw new Error(`Failed jobs unavailable (${failuresResponse.status}).`)
      if (!auditResponse.ok) throw new Error(`Audit trail unavailable (${auditResponse.status}).`)
      const value = await healthResponse.json() as Health
      const failureValue = await failuresResponse.json() as { failures: Failure[] }
      const auditValue = await auditResponse.json() as { events: AuditEvent[] }
      if (!signal?.aborted) {
        setHealth(value); setFailures(failureValue.failures); setAudit(auditValue.events)
        setDraft(Object.fromEntries(fields.map(({ key }) => [key, String(value.limits[key])])) as Record<keyof Limits, string>)
        setError('')
      }
    } catch (e) { if (!signal?.aborted) setError(e instanceof Error ? e.message : 'Operations unavailable.') }
  }
  useEffect(() => { const controller = new AbortController(); void load(controller.signal); return () => controller.abort() }, [])
  const save = async () => {
    if (!draft || fields.some(({ key }) => !/^\d+$/.test(draft[key]) || Number(draft[key]) > 1000000000)) { setError('Limits must be whole numbers from 0 to 1,000,000,000.'); return }
    setWorking('limits'); setError(''); setNotice('')
    try {
      const limits = Object.fromEntries(fields.map(({ key }) => [key, Number(draft[key])]))
      const response = await fetch('/api/operations/limits', { method: 'PUT', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf }, body: JSON.stringify(limits) })
      if (!response.ok) { const body = await response.json().catch(() => null) as { error?: string } | null; throw new Error(body?.error ?? `Save failed (${response.status}).`) }
      await load(); setNotice('Usage limits saved.')
    } catch (e) { setError(e instanceof Error ? e.message : 'Usage limits could not be saved.') }
    finally { setWorking('') }
  }
  const retry = async (failure: Failure) => {
    setWorking(`retry:${failure.meetingId}`); setError(''); setNotice('')
    try {
      const response = await fetch(`/api/meetings/${encodeURIComponent(failure.meetingId)}/processing/retry`, { method: 'POST', credentials: 'same-origin', headers: { 'X-CSRF-Token': csrf } })
      if (!response.ok) { const body = await response.json().catch(() => null) as { error?: string } | null; throw new Error(body?.error ?? `Retry failed (${response.status}).`) }
      await load(); setNotice('Processing retry queued.')
    } catch (e) { setError(e instanceof Error ? e.message : 'Processing retry failed.') }
    finally { setWorking('') }
  }
  return <section className="settings-form">
    <div className="form-intro"><div><h2>Usage and operations</h2><p>Monthly usage, workspace job status, failed processing and recent audit events.</p></div></div>
    {error && <p className="message error" role="alert">{error}</p>}{notice && <p role="status">{notice}</p>}
    {health && draft ? <>
      <p>Pending jobs: {health.pendingJobs} · Failed jobs: {health.failedJobs} · Pending deletions: {health.pendingDeletions}</p>
      <form onSubmit={e => { e.preventDefault(); void save() }}>
        <div className="form-fields">{fields.map(({ key, label, unit }) => <label className="field" key={key}><span>{label} monthly limit ({unit})</span><input type="number" min="0" max="1000000000" step="1" required value={draft[key]} disabled={!editable || !!working} onChange={e => setDraft({ ...draft, [key]: e.target.value })} /><small>Used this month: {health.used[key].toLocaleString()} {unit}</small></label>)}
          {editable ? <button className="button primary" disabled={!!working}>{working === 'limits' ? 'Saving…' : 'Save limits'}</button> : <p className="helper">Only workspace owners and admins can change limits.</p>}
        </div>
      </form>
      <div><h3>Failed processing</h3>{failures.length === 0 ? <p className="helper">No failed processing jobs.</p> : <ul className="item-list">{failures.map(failure => <li key={`${failure.meetingId}:${failure.generation}`}><div><strong>{failure.title || failure.meetingId}</strong><p className="muted">{failure.code === 'usage_limit' ? 'Monthly usage limit reached' : 'Processing attempts exhausted'} · {failure.attempts} {failure.attempts === 1 ? 'attempt' : 'attempts'} · {new Date(failure.recordedAt).toLocaleString()}</p></div>{editable && <button className="button small secondary" disabled={!!working} onClick={() => void retry(failure)}>{working === `retry:${failure.meetingId}` ? 'Retrying…' : 'Retry processing'}</button>}</li>)}</ul>}</div>
      <div><h3>Audit trail</h3>{audit.length === 0 ? <p className="helper">No audit events yet.</p> : <ul className="item-list">{audit.map(event => <li key={event.id}><div><strong>{actionLabels[event.action] ?? event.action}</strong><p className="muted">{event.actorEmail}{event.meetingId ? ` · meeting ${event.meetingId}` : ''} · {new Date(event.createdAt).toLocaleString()}</p></div></li>)}</ul>}</div>
    </> : <p className="helper">Operations data unavailable.</p>}
    <button className="button secondary" disabled={!!working} onClick={() => void load()}>Refresh operations</button>
  </section>
}
