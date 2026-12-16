import { useEffect, useState } from 'react'
import { date } from '../api'
import type { Retention } from '../types'

export function RetentionForm({ retention, busy, onSave }: { retention: Retention | null; busy: boolean; onSave: (value: Retention) => void }) {
  const [audioDays, setAudioDays] = useState('')
  const [resultDays, setResultDays] = useState('')
  useEffect(() => { if (retention) { setAudioDays(String(retention.audioDays)); setResultDays(String(retention.resultDays)) } }, [retention])
  return <form className="settings-form retention-form" onSubmit={e => { e.preventDefault(); if (retention && window.confirm('Save retention settings? Zero days makes data immediately eligible for cleanup. External copies and backups may remain.')) onSave({ audioDays: Number(audioDays), resultDays: Number(resultDays) }) }}><div className="form-intro"><div><h2>Retention</h2><p>Choose how long recordings and results remain eligible for storage.</p></div></div><p className="helper">Zero days makes data immediately eligible for cleanup. Backups and copies in Google Docs, Linear and Slack may remain.</p>{retention ? <div className="form-fields"><div className="field-grid"><label className="field"><span>Recording retention (days)</span><input type="number" min="0" max="3650" step="1" required value={audioDays} disabled={busy} onChange={e => setAudioDays(e.target.value)} /></label><label className="field"><span>Results retention (days)</span><input type="number" min="0" max="3650" step="1" required value={resultDays} disabled={busy} onChange={e => setResultDays(e.target.value)} /></label></div><button className="button primary" disabled={busy}>Save retention</button></div> : <p className="helper">Retention settings unavailable.</p>}</form>
}
