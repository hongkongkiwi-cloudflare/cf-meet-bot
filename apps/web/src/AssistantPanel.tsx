import { useEffect, useRef, useState } from 'react'

export type AssistantSettings = { notesEnabled: boolean; liveEnabled: boolean; livePrompt: string; audience: 'private' | 'meeting'; toolNames: string[] }

export function AssistantFields({ value, onChange, disabled }: { value: AssistantSettings; onChange: (value: AssistantSettings) => void; disabled: boolean }) {
  return <div className="form-fields"><label className="override-toggle"><input type="checkbox" checked={value.notesEnabled} disabled={disabled} onChange={e => onChange({ ...value, notesEnabled: e.target.checked })} /> Enable meeting notes</label><label className="override-toggle"><input type="checkbox" checked={value.liveEnabled} disabled={disabled} onChange={e => onChange({ ...value, liveEnabled: e.target.checked })} /> Enable live assistant</label><label className="field"><span>Live assistant instructions</span><textarea rows={5} maxLength={8000} required value={value.livePrompt} disabled={disabled} onChange={e => onChange({ ...value, livePrompt: e.target.value })} /></label><label className="field"><span>Response audience setting</span><select value={value.audience} disabled={disabled} onChange={e => onChange({ ...value, audience: e.target.value as AssistantSettings['audience'] })}><option value="private">Private</option><option value="meeting">Meeting</option></select></label><p className="helper">Private web answers are private regardless of this setting. Native meeting chat is not available.</p>{!value.notesEnabled && !value.liveEnabled && <p className="message error">Both notes and live assistant are disabled. Scheduling is blocked until at least one mode is enabled.</p>}</div>
}

export function ToolApproval({ tools, value, onChange, disabled, onApprove }: { tools: string[]; value: AssistantSettings; onChange: (value: AssistantSettings) => void; disabled: boolean; onApprove: (names: string[], audience: 'private' | 'meeting') => Promise<boolean> }) {
  const [selected, setSelected] = useState<string[]>([])
  const [audience, setAudience] = useState<'private' | 'meeting'>('private')
  const [approved, setApproved] = useState(false)
  return <div className="form-fields"><h3>Read-only Linear tools</h3><p>Run the Linear MCP diagnostic in Connections to discover tools. Approval replaces the previous tool approval. Only approved read-only tools can be used; the server verifies each name.</p><p>Currently configured: {value.toolNames.join(', ') || 'None'}</p>{tools.length ? tools.map(name => <label className="override-toggle" key={name}><input type="checkbox" checked={selected.includes(name)} disabled={disabled} onChange={e => { setSelected(e.target.checked ? [...selected, name] : selected.filter(item => item !== name)); setApproved(false) }} /> {name}</label>) : <p>No tools discovered in this workspace session.</p>}<label className="field"><span>Tool data audience approval</span><select value={audience} disabled={disabled} onChange={e => { setAudience(e.target.value as 'private' | 'meeting'); setApproved(false) }}><option value="private">Private only</option><option value="meeting">Meeting</option></select></label><button type="button" className="button secondary" disabled={disabled || !tools.length} onClick={async () => { if (window.confirm(`Replace tool approval with ${selected.join(', ') || 'no tools'}? Tool data audience: ${audience}.`)) setApproved(await onApprove(selected, audience)) }}>Approve selected read-only tools</button>{approved && <><p role="status">Approval saved. Apply the selection and save defaults to enable these tools.</p><button type="button" className="button secondary" disabled={disabled} onClick={() => onChange({ ...value, toolNames: selected })}>Use approved selection</button></>}</div>
}

export function AssistantPanel({ meetingId, runId, csrf }: { meetingId: string; runId: string; csrf: string }) {
  const [question, setQuestion] = useState('')
  const [result, setResult] = useState<{ status: string; reply?: string } | null>(null)
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
  const controller = useRef<AbortController | null>(null)
  useEffect(() => () => { controller.current?.abort() }, [meetingId, runId])
  const submit = async () => {
    if (pending || !question.trim()) return
    const request = new AbortController(); controller.current = request
    setPending(true); setError(''); setResult(null)
    try {
      const response = await fetch(`/api/meetings/${encodeURIComponent(meetingId)}/assistant`, { method: 'POST', credentials: 'same-origin', signal: request.signal, headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf }, body: JSON.stringify({ runId, eventId: crypto.randomUUID(), question: question.trim(), transport: 'private_web' }) })
      if (!response.ok) { let message = `Request failed (${response.status}).`; try { const body = await response.json() as { error?: string }; if (body.error) message = body.error } catch { /* Keep the HTTP status. */ } throw new Error(message) }
      const value = await response.json() as { status: string; reply?: string }
      if (!request.signal.aborted) setResult(value)
    } catch (e) { if (!request.signal.aborted) setError(e instanceof Error ? e.message : 'Assistant request failed.') }
    finally { if (!request.signal.aborted) setPending(false) }
  }
  return <section className="detail-section" aria-label="Private meeting assistant"><h3>Private meeting assistant</h3><p>Ask an explicit question about the current capture. Answers appear only here; native meeting chat is unavailable.</p><form onSubmit={e => { e.preventDefault(); void submit() }}><label className="field"><span>Question</span><textarea required maxLength={8000} rows={3} value={question} disabled={pending} onChange={e => setQuestion(e.target.value)} /></label><button className="button secondary" disabled={pending || !question.trim()}>{pending ? 'Asking…' : 'Ask privately'}</button></form>{error && <p role="alert">{error} The request may have been processed; check before submitting again.</p>}{result && <div role="status"><p>Assistant status: {result.status}</p>{result.status === 'replied' && (typeof result.reply === 'string' ? <p>{result.reply}</p> : <p>No reply was returned.</p>)}</div>}</section>
}
