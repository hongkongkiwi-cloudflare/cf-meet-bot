import { useEffect, useRef, useState } from 'react'

type Part = { seq: number; startSample: number; sampleCount: number; url: string }
type Descriptor = { format: { sampleRate: number }; totalSamples: number; parts: Part[] }

export function MeetingAudio({ meetingId }: { meetingId: string }) {
  const [open, setOpen] = useState(false)
  const [audio, setAudio] = useState<'legacy' | Descriptor | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const controller = useRef<AbortController | null>(null)
  const base = `/api/meetings/${encodeURIComponent(meetingId)}/audio`
  useEffect(() => () => { controller.current?.abort() }, [meetingId])
  const toggle = async () => {
    if (open) { controller.current?.abort(); setOpen(false); setLoading(false); return }
    setOpen(true); setAudio(null); setError(''); setLoading(true)
    const request = new AbortController(); controller.current = request
    try {
      const response = await fetch(base, { credentials: 'same-origin', signal: request.signal })
      if (!response.ok) throw new Error(response.status === 410 ? 'This recording has expired.' : `Recording unavailable (${response.status}).`)
      if ((response.headers.get('content-type') ?? '').includes('audio/wav')) { await response.body?.cancel(); if (!request.signal.aborted) setAudio('legacy') }
      else {
        const value = await response.json() as Descriptor
        if (!Array.isArray(value.parts) || value.parts.some(part => part.url !== `${base}?part=${part.seq}`)) throw new Error('Invalid recording descriptor.')
        if (!request.signal.aborted) setAudio(value)
      }
    } catch (e) { if (!request.signal.aborted) setError(e instanceof Error ? e.message : 'Recording unavailable.') }
    finally { if (!request.signal.aborted) setLoading(false) }
  }
  return <section className="detail-section"><h3>Recording</h3><button className="button secondary" onClick={() => void toggle()}>{open ? 'Close recording' : 'Open recording controls'}</button>{open && <>{loading && <p role="status">Loading recording information…</p>}{error && <p role="alert">{error}</p>}{audio === 'legacy' ? <audio controls preload="none" src={base} onError={() => setError('Recording playback failed. It may have expired or become unavailable.')} >Audio playback is not supported by this browser.</audio> : audio && <div>{audio.parts.map(part => <div key={part.seq}><p>Part {part.seq + 1}</p><audio controls preload="none" src={part.url} onError={() => setError('Recording playback failed. It may have expired or become unavailable.')}>Audio playback is not supported by this browser.</audio></div>)}</div>}</>}</section>
}
