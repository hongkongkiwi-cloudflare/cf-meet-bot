import { useEffect, useRef, useState } from 'react'

type Result = { status: 'succeeded' | 'unknown' | 'failed'; externalFound: boolean | null; url?: string; reason: 'verified' | 'not_found' | 'insufficient_evidence' | 'unavailable' }

export function ExportReconciliation({ kind, operationKey, csrf, busy, onVerified }: { kind: 'linear' | 'google-doc' | 'slack'; operationKey: string; csrf: string; busy: boolean; onVerified: () => void }) {
  const controller = useRef<AbortController | null>(null)
  const [working, setWorking] = useState(false)
  const [message, setMessage] = useState('')
  useEffect(() => () => { controller.current?.abort() }, [])

  const check = async () => {
    if (working) return
    const request = new AbortController(); controller.current = request; setWorking(true); setMessage('')
    try {
      const response = await fetch('/api/exports/reconcile', { method: 'POST', credentials: 'same-origin', signal: request.signal, headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf }, body: JSON.stringify({ kind, operationKey }) })
      if (!response.ok) throw new Error('Readback unavailable. The export outcome remains unknown.')
      const result = await response.json() as Result
      if (request.signal.aborted) return
      if (result.status === 'succeeded' && result.reason === 'verified' && result.externalFound === true) {
        setMessage('Export verified.')
        if (kind === 'google-doc') onVerified()
      } else if (result.reason === 'not_found') setMessage('The destination did not find the export. Its outcome remains unknown; do not retry blindly.')
      else if (result.reason === 'unavailable') setMessage('Readback is unavailable. The export outcome remains unknown; do not retry blindly.')
      else setMessage('There is insufficient evidence to confirm the export. Do not retry blindly.')
    } catch {
      if (!request.signal.aborted) setMessage('Readback unavailable. The export outcome remains unknown; do not retry blindly.')
    } finally { if (!request.signal.aborted) setWorking(false) }
  }

  return <div><button className="button small secondary" disabled={busy || working} onClick={check}>{working ? 'Checking…' : 'Check export status'}</button>{message && <p role="status">{message}</p>}</div>
}
