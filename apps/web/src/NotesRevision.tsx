import { useEffect, useRef, useState } from 'react'

type Segment = { id: string; startMs: number; endMs: number; text: string; speaker?: string | null }
type Request = { expectedGeneration: number; expectedRevision: number; edits: { segmentId: string; text?: string; speaker?: string | null }[]; regenerateSummary: boolean; idempotencyKey: string }
type Pending = { payload: Request }

function readPending(key: string, generation: unknown): { pending: Pending | null; invalid: boolean } {
  try {
    const value = sessionStorage.getItem(key)
    if (!value) return { pending: null, invalid: false }
    const stored: unknown = JSON.parse(value)
    if (!stored || typeof stored !== 'object' || !('payload' in stored)) throw new Error('Invalid request')
    const payload = stored.payload as Request
    if (!payload || typeof payload !== 'object' || Object.keys(payload).some(key => !['expectedGeneration', 'expectedRevision', 'edits', 'regenerateSummary', 'idempotencyKey'].includes(key)) ||
      !Number.isSafeInteger(payload.expectedGeneration) || payload.expectedGeneration < 1 || payload.expectedGeneration !== generation ||
      !Number.isSafeInteger(payload.expectedRevision) || payload.expectedRevision < 0 || payload.expectedRevision >= Number.MAX_SAFE_INTEGER ||
      typeof payload.regenerateSummary !== 'boolean' || typeof payload.idempotencyKey !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(payload.idempotencyKey) ||
      !Array.isArray(payload.edits) || payload.edits.length > 200) throw new Error('Invalid request')
    const ids = new Set<string>()
    for (const edit of payload.edits) {
      if (!edit || typeof edit !== 'object' || Object.keys(edit).some(key => !['segmentId', 'text', 'speaker'].includes(key)) ||
        typeof edit.segmentId !== 'string' || !edit.segmentId || ids.has(edit.segmentId) ||
        !Object.hasOwn(edit, 'text') && !Object.hasOwn(edit, 'speaker') ||
        Object.hasOwn(edit, 'text') && (typeof edit.text !== 'string' || !edit.text.trim() || edit.text.length > 10000) ||
        Object.hasOwn(edit, 'speaker') && edit.speaker !== null && (typeof edit.speaker !== 'string' || !edit.speaker.trim() || edit.speaker.length > 200)) throw new Error('Invalid request')
      ids.add(edit.segmentId)
    }
    return { pending: { payload }, invalid: false }
  } catch { return { pending: null, invalid: true } }
}

export function NotesRevision({ workspaceId, meetingId, generation, revision, segments, csrf, editable, onReload }: { workspaceId: string; meetingId: string; generation: unknown; revision: number; segments: Segment[]; csrf: string; editable: boolean; onReload: () => void }) {
  const storageKey = `notes-revision:${workspaceId}:${meetingId}`
  const [stored] = useState(() => readPending(storageKey, generation))
  const [pending, setPending] = useState<Pending | null>(stored.pending)
  const pendingRef = useRef<Pending | null>(stored.pending)
  const controller = useRef<AbortController | null>(null)
  useEffect(() => () => { controller.current?.abort() }, [workspaceId, meetingId])
  const [editing, setEditing] = useState<string | null>(null)
  const [text, setText] = useState('')
  const [speaker, setSpeaker] = useState('')
  const [working, setWorking] = useState(false)
  const [message, setMessage] = useState('')
  const [stale, setStale] = useState(false)
  const time = (ms: number) => { const seconds = Math.floor(ms / 1000); return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}` }
  const send = async (payload: Request) => {
    if (controller.current || pendingRef.current?.payload.idempotencyKey !== payload.idempotencyKey) return
    const request = new AbortController(); controller.current = request
    const active = () => !request.signal.aborted && controller.current === request && pendingRef.current?.payload.idempotencyKey === payload.idempotencyKey
    setWorking(true); setMessage('')
    try {
      const response = await fetch(`/api/meetings/${encodeURIComponent(meetingId)}/revisions`, { method: 'POST', credentials: 'same-origin', signal: request.signal, headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf }, body: JSON.stringify(payload) })
      if (!active()) return
      if (response.status === 409) { sessionStorage.removeItem(storageKey); pendingRef.current = null; setPending(null); setStale(true); setMessage('Notes changed or another revision is in progress. Reload the current revision before making changes.'); return }
      if (!response.ok) {
        throw new Error('Request outcome could not be confirmed.')
      }
      const result = await response.json() as { revision: number; status: 'pending' | 'ready' }
      if (!active()) return
      if (result.status === 'ready') { sessionStorage.removeItem(storageKey); pendingRef.current = null; setPending(null); onReload() }
      else setMessage(`Revision ${result.revision} is pending. Check again using the same request.`)
    } catch { if (active()) setMessage('Request outcome could not be confirmed. Check again using the same request; do not submit a new revision.') }
    finally { if (!request.signal.aborted && controller.current === request) { controller.current = null; setWorking(false) } }
  }
  const submit = (edits: Request['edits'], regenerateSummary: boolean) => {
    if (stored.invalid || pendingRef.current || controller.current) return
    if (!Number.isSafeInteger(generation) || (generation as number) < 1) { setMessage('The capture generation is unavailable. Reload the meeting.'); return }
    if (regenerateSummary && !window.confirm('Regenerate the summary using the edited transcript? This creates a new immutable revision.')) return
    const payload: Request = { expectedGeneration: generation as number, expectedRevision: revision, edits, regenerateSummary, idempotencyKey: crypto.randomUUID() }
    const next = { payload }; sessionStorage.setItem(storageKey, JSON.stringify(next)); pendingRef.current = next; setPending(next); void send(payload)
  }
  return <div className="detail-section"><p className="section-label">The conversation</p><h3>Transcript</h3><p>Current revision {revision}. Each saved revision is immutable.</p>{stored.invalid && <p className="message error" role="alert">The saved revision request is invalid or belongs to another capture. New requests are blocked; contact support to reconcile it.</p>}{message && <p className="message error" role="alert">{message}</p>}{stale && <button className="button secondary" onClick={onReload}>Reload current revision</button>}{pending && <div className="inline-prompt"><p>A revision request is pending or its outcome is unknown. Check it before submitting another revision.</p><button className="button secondary" disabled={working || !editable} onClick={() => void send(pending.payload)}>Check revision request</button></div>}{segments.length ? <div className="transcript">{segments.map(segment => <div className="segment" key={segment.id}><span>{time(segment.startMs)}</span><div>{editing === segment.id ? <form onSubmit={e => { e.preventDefault(); if (!text.trim() || text.length > 10000 || speaker.length > 200 || (speaker && !speaker.trim())) return; submit([{ segmentId: segment.id, text, speaker: speaker || null }], false) }}><label className="field"><span>Speaker</span><input maxLength={200} value={speaker} disabled={working || !!pending || stale || stored.invalid} onChange={e => setSpeaker(e.target.value)} /></label><label className="field"><span>Transcript text</span><textarea required maxLength={10000} rows={4} value={text} disabled={working || !!pending || stale || stored.invalid} onChange={e => setText(e.target.value)} /></label><p className="helper">Saving this edit leaves the summary unchanged. Regenerate it separately if needed.</p><button className="button small primary" disabled={working || !!pending || stale || stored.invalid}>Save edit</button> <button type="button" className="button small secondary" disabled={working || !!pending} onClick={() => setEditing(null)}>Cancel</button></form> : <><strong>{segment.speaker || 'Speaker'}</strong><p>{segment.text}</p>{editable && <button className="button small secondary" disabled={working || !!pending || stale || stored.invalid} onClick={() => { setEditing(segment.id); setText(segment.text); setSpeaker(segment.speaker ?? '') }}>Edit segment</button>}</>}</div></div>)}</div> : <p className="muted">No transcript available yet.</p>}{editable && segments.length > 0 && <><p className="helper">Regeneration uses the current saved transcript. Save any edit first.</p><button className="button secondary" disabled={working || !!pending || stale || stored.invalid || !!editing} onClick={() => submit([], true)}>Regenerate summary</button></>}</div>
}
