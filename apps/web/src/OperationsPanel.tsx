import { useEffect, useState } from 'react'

type Limits = { capture_seconds: number; transcription_seconds: number; summary_requests: number; assistant_requests: number }
type Health = { limits: Limits; used: Limits; pendingJobs: number; failedJobs: number; pendingDeletions: number }
const fields: { key: keyof Limits; label: string; unit: string }[] = [
  { key: 'capture_seconds', label: 'Capture', unit: 'seconds' },
  { key: 'transcription_seconds', label: 'Transcription', unit: 'seconds' },
  { key: 'summary_requests', label: 'Summary', unit: 'requests' },
  { key: 'assistant_requests', label: 'Assistant', unit: 'requests' },
]

export function OperationsPanel({ csrf, editable }: { csrf: string; editable: boolean }) {
  const [health, setHealth] = useState<Health | null>(null)
  const [draft, setDraft] = useState<Record<keyof Limits, string> | null>(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [working, setWorking] = useState(false)
  const load = async (signal?: AbortSignal) => {
    try {
      const response = await fetch('/api/operations', { credentials: 'same-origin', signal })
      if (!response.ok) throw new Error(`Operations unavailable (${response.status}).`)
      const value = await response.json() as Health
      if (!signal?.aborted) { setHealth(value); setDraft(Object.fromEntries(fields.map(({ key }) => [key, String(value.limits[key])])) as Record<keyof Limits, string>); setError('') }
    } catch (e) { if (!signal?.aborted) setError(e instanceof Error ? e.message : 'Operations unavailable.') }
  }
  useEffect(() => { const controller = new AbortController(); void load(controller.signal); return () => controller.abort() }, [])
  const save = async () => {
    if (!draft || fields.some(({ key }) => !/^\d+$/.test(draft[key]) || Number(draft[key]) > 1000000000)) { setError('Limits must be whole numbers from 0 to 1,000,000,000.'); return }
    setWorking(true); setError(''); setNotice('')
    try {
      const limits = Object.fromEntries(fields.map(({ key }) => [key, Number(draft[key])]))
      const response = await fetch('/api/operations/limits', { method: 'PUT', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf }, body: JSON.stringify(limits) })
      if (!response.ok) { const body = await response.json().catch(() => null) as { error?: string } | null; throw new Error(body?.error ?? `Save failed (${response.status}).`) }
      await load(); setNotice('Usage limits saved.')
    } catch (e) { setError(e instanceof Error ? e.message : 'Usage limits could not be saved.') }
    finally { setWorking(false) }
  }
  return <section className="settings-form"><div className="form-intro"><div><h2>Usage and operations</h2><p>Monthly usage and workspace job status.</p></div></div>{error && <p className="message error" role="alert">{error}</p>}{notice && <p role="status">{notice}</p>}{health && draft ? <><p>Pending jobs: {health.pendingJobs} · Failed jobs: {health.failedJobs} · Pending deletions: {health.pendingDeletions}</p><form onSubmit={e => { e.preventDefault(); void save() }}><div className="form-fields">{fields.map(({ key, label, unit }) => <label className="field" key={key}><span>{label} monthly limit ({unit})</span><input type="number" min="0" max="1000000000" step="1" required value={draft[key]} disabled={!editable || working} onChange={e => setDraft({ ...draft, [key]: e.target.value })} /><small>Used this month: {health.used[key].toLocaleString()} {unit}</small></label>)}{editable ? <button className="button primary" disabled={working}>Save limits</button> : <p className="helper">Only workspace owners and admins can change limits.</p>}</div></form></> : <p className="helper">Operations data unavailable.</p>}<button className="button secondary" disabled={working} onClick={() => void load()}>Refresh operations</button></section>
}
