import { useCallback, useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import './style.css'
import { UpcomingMeetings } from './UpcomingMeetings'
import { LibraryPanel } from './LibraryPanel'
import { OperationsPanel } from './OperationsPanel'
import { IconAlert, IconBan, IconCheck, IconConnections, IconEmptyMark, IconMeetings, IconSettings, IconWorkspace } from './icons'
import { ApiError, api, errorMessage } from './api'
import type { CapturePolicy, CaptureSchedule, Detail, Invitation, Member, Options, Overview, Retention, Session, Settings, Tab, Workspace } from './types'
import { MeetingDetail } from './components/MeetingDetail'
import { SettingsForm } from './components/SettingsForm'
import { CapturePolicyForm } from './components/CapturePolicyForm'
import { WorkspacePanel } from './components/WorkspacePanel'
import { RetentionForm } from './components/RetentionForm'
import { Connection } from './components/Connection'

function App() {
  const [session, setSession] = useState<Session | null | undefined>(undefined)
  const [inviteToken, setInviteToken] = useState(() => {
    const url = new URL(window.location.href)
    const token = url.searchParams.get('invite')
    if (token) { sessionStorage.setItem('workspace-invite', token); url.searchParams.delete('invite'); window.history.replaceState(null, '', url.pathname + url.search + url.hash) }
    return token || sessionStorage.getItem('workspace-invite') || ''
  })
  const [workspaces, setWorkspaces] = useState<Workspace[]>([])
  const [members, setMembers] = useState<Member[]>([])
  const [invitations, setInvitations] = useState<Invitation[]>([])
  const [workspaceRevision, setWorkspaceRevision] = useState(0)
  const [inviteLink, setInviteLink] = useState<{ inviteUrl: string; expiresAt: string } | null>(null)
  const [overview, setOverview] = useState<Overview | null>(null)
  const [detail, setDetail] = useState<Detail | null>(null)
  const [requestedMeeting, setRequestedMeeting] = useState(() => new URL(window.location.href).searchParams.get('meeting'))
  const [selected, setSelected] = useState<string | null>(() => new URL(window.location.href).searchParams.get('meeting'))
  const [detailError, setDetailError] = useState('')
  const [tab, setTab] = useState<Tab>('meetings')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [loading, setLoading] = useState(false)
  const [detailLoading, setDetailLoading] = useState(false)
  const [busy, setBusy] = useState('')
  const [revision, setRevision] = useState(0)
  const [detailRevision, setDetailRevision] = useState(0)
  const [options, setOptions] = useState<Options | null>(null)
  const [diagnostic, setDiagnostic] = useState<{ connected: boolean; tools: string[] } | null>(null)
  const [policy, setPolicy] = useState<CapturePolicy | null>(null)
  const [retention, setRetention] = useState<Retention | null>(null)
  const [deletion, setDeletion] = useState<{ workspaceId: string; id: string; status: 'pending' | 'stop_pending' | 'cleaning' | 'deleted'; stopPending?: boolean; lastError?: string | null } | null>(null)
  const [checkingDeletion, setCheckingDeletion] = useState(false)
  const deletionRequest = useRef<AbortController | null>(null)
  const [captureApproval, setCaptureApproval] = useState<{ workspaceId: string; meetingId: string; generation: unknown; title: string } | null>(null)
  const [uncertainCaptures, setUncertainCaptures] = useState<string[]>([])
  const captureDialog = useRef<HTMLDialogElement>(null)
  const [approval, setApproval] = useState<{ meetingId: string; generation: unknown; revision: number; index: number; text: string; retryFailed: boolean } | null>(null)
  const [uncertainExports, setUncertainExports] = useState<string[]>([])
  const [noteApproval, setNoteApproval] = useState<{ kind: 'google-doc' | 'slack'; meetingId: string; generation: unknown; revision: number; channel: string | null; usesDoc: boolean; retryFailed: boolean } | null>(null)
  const [uncertainNotes, setUncertainNotes] = useState<string[]>([])
  const noteDialog = useRef<HTMLDialogElement>(null)
  const dialog = useRef<HTMLDialogElement>(null)
  const lastFocus = useRef<HTMLElement | null>(null)
  const canConfigure = session?.organization.role === 'owner' || session?.organization.role === 'admin'
  const isOwner = session?.organization.role === 'owner'
  const fail = useCallback((e: unknown) => {
    if (e instanceof DOMException && e.name === 'AbortError') return
    if (e instanceof ApiError && e.status === 401) { setSession(null); setOverview(null); setDetail(null); setSelected(null); setError('Your session has ended. Sign in again.'); return }
    setError(errorMessage(e))
  }, [])
  useEffect(() => {
    const controller = new AbortController()
    api<{ user: null } | Session>('/api/session', { signal: controller.signal }).then(data => setSession(data.user ? data as Session : null)).catch(e => { if (!(e instanceof DOMException && e.name === 'AbortError')) { setSession(null); fail(e) } })
    return () => controller.abort()
  }, [fail])
  useEffect(() => {
    if (!session) return
    const controller = new AbortController()
    api<{ workspaces: Workspace[]; currentWorkspaceId: string }>('/api/workspaces', { signal: controller.signal }).then(data => setWorkspaces(data.workspaces)).catch(fail)
    return () => controller.abort()
  }, [session, workspaceRevision, fail])
  useEffect(() => {
    if (!session || tab !== 'workspace') return
    const controller = new AbortController(); setMembers([]); setInvitations([])
    api<{ members: Member[]; invitations: Invitation[] }>(`/api/workspaces/${encodeURIComponent(session.organization.id)}/members`, { signal: controller.signal }).then(data => { setMembers(data.members); setInvitations(data.invitations) }).catch(fail)
    return () => controller.abort()
  }, [session, tab, workspaceRevision, fail])
  useEffect(() => {
    if (!session) return
    const controller = new AbortController(); setLoading(true)
    api<Overview>('/api/overview', { signal: controller.signal }).then(data => { if (!controller.signal.aborted) setOverview(data) }).catch(fail).finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [session, revision, fail])
  useEffect(() => {
    if (!session || !canConfigure || tab !== 'workspace') { setRetention(null); return }
    const controller = new AbortController(); setRetention(null)
    api<Retention>('/api/retention', { signal: controller.signal }).then(value => { if (!controller.signal.aborted) setRetention(value) }).catch(fail)
    return () => controller.abort()
  }, [session, canConfigure, tab, fail])
  useEffect(() => {
    if (!session || !selected) { setDetail(null); return }
    const controller = new AbortController(); setDetail(null); setDetailError(''); setDetailLoading(true)
    api<Detail>(`/api/meetings/${encodeURIComponent(selected)}`, { signal: controller.signal }).then(value => { if (!controller.signal.aborted) setDetail({ ...value, revision: value.revision ?? 0 }) }).catch(e => { if (controller.signal.aborted) return; if (e instanceof ApiError && e.status === 404) setDetailError('This meeting cannot be accessed in the current workspace. Select the workspace that contains it, or choose another meeting.'); else { setDetailError('Meeting details could not be loaded.'); fail(e) } }).finally(() => { if (!controller.signal.aborted) setDetailLoading(false) })
    return () => controller.abort()
  }, [session, selected, detailRevision, fail])
  useEffect(() => {
    if (!session || !overview?.connections.linear.connected || !canConfigure) { setOptions(null); return }
    const controller = new AbortController()
    api<Options>('/api/linear/options', { signal: controller.signal }).then(setOptions).catch(fail)
    return () => controller.abort()
  }, [session, overview?.connections.linear.connected, canConfigure, revision, fail])
  useEffect(() => {
    if (!session) { setPolicy(null); return }
    const controller = new AbortController(); setPolicy(null)
    api<{ policy: CapturePolicy }>('/api/capture/policy', { signal: controller.signal }).then(data => setPolicy(data.policy)).catch(fail)
    return () => controller.abort()
  }, [session, fail])
  useEffect(() => {
    setCaptureApproval(null); setApproval(null); setNoteApproval(null)
  }, [session?.organization.id, selected])
  useEffect(() => () => { deletionRequest.current?.abort() }, [session?.organization.id])
  useEffect(() => {
    if (captureApproval && captureDialog.current && !captureDialog.current.open) captureDialog.current.showModal()
    if (!captureApproval && captureDialog.current?.open) { captureDialog.current.close(); lastFocus.current?.focus() }
  }, [captureApproval])
  useEffect(() => {
    if (approval !== null && dialog.current && !dialog.current.open) dialog.current.showModal()
    if (approval === null && dialog.current?.open) { dialog.current.close(); lastFocus.current?.focus() }
  }, [approval])
  useEffect(() => {
    if (noteApproval && noteDialog.current && !noteDialog.current.open) noteDialog.current.showModal()
    if (!noteApproval && noteDialog.current?.open) { noteDialog.current.close(); lastFocus.current?.focus() }
  }, [noteApproval])
  const mutate = async <T,>(key: string, path: string, method = 'POST', body?: unknown): Promise<T | undefined> => {
    if (!session || busy) return undefined
    setBusy(key); setError(''); setNotice('')
    try { return await api<T>(path, { method, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }, session.csrfToken) }
    catch (e) { fail(e); return undefined } finally { setBusy('') }
  }
  const refresh = () => setRevision(n => n + 1)
  const saveSettings = async (settings: Settings) => {
    const result = await mutate<unknown>('settings', '/api/settings', 'POST', settings)
    if (result !== undefined) { setNotice('Organization defaults saved.'); refresh() }
  }
  const saveOverride = async (settings: Record<string, unknown>) => {
    if (!selected) return
    const result = await mutate<unknown>('override', `/api/meetings/${encodeURIComponent(selected)}/settings`, 'PUT', settings)
    if (result !== undefined) { setNotice('Meeting settings saved.'); setDetailRevision(n => n + 1) }
  }
  const approve = async () => {
    if (approval === null || busy) return
    const { meetingId, index, generation, revision, retryFailed } = approval
    const result = await mutate<{ status: string; issueUrl?: string }>('approve', `/api/meetings/${encodeURIComponent(meetingId)}/actions/${index}/approve`, 'POST', { generation, revision, ...(retryFailed ? { retryFailed: true } : {}) })
    setApproval(null)
    if (!result || result.status === 'unknown') setUncertainExports(items => [...items, `${meetingId}:${index}`])
    if (result) setNotice(result.status === 'unknown' ? 'The export outcome is unknown. Check Linear manually before taking further action.' : 'Action export requested.')
    if (selected === meetingId) setDetailRevision(n => n + 1)
  }
  const exportNote = async () => {
    if (!noteApproval || busy) return
    const { kind, meetingId, generation, revision, channel, retryFailed } = noteApproval
    const result = await mutate<{ status: string; url?: string }>('note-export', `/api/meetings/${encodeURIComponent(meetingId)}/export/${kind}`, 'POST', { generation, revision, ...(retryFailed ? { retryFailed: true } : {}) })
    setNoteApproval(null)
    if (!result || result.status === 'unknown') setUncertainNotes(items => [...items, `${meetingId}:${kind}${channel ? `:${channel}` : ''}`])
    if (result) setNotice(result.status === 'unknown' ? 'Export outcome unknown. Check the destination manually; do not retry.' : `Export status: ${result.status}`)
    if (selected === meetingId) setDetailRevision(n => n + 1)
  }
  const scheduleCapture = async () => {
    if (!captureApproval || !session || busy) return
    const { workspaceId, meetingId, generation } = captureApproval
    if (workspaceId !== session.organization.id || selected !== meetingId || detail?.meeting.id !== meetingId || detail.meeting.generation !== generation) { setCaptureApproval(null); setError('The selected meeting or workspace changed. Review the meeting again.'); return }
    setBusy('capture'); setError(''); setNotice('')
    try {
      const result = await api<{ schedule: CaptureSchedule }>(`/api/meetings/${encodeURIComponent(meetingId)}/capture/schedule`, { method: 'POST', body: JSON.stringify({}) }, session.csrfToken)
      if (result.schedule.status === 'unknown') setUncertainCaptures(items => [...items, `${workspaceId}:${meetingId}`])
      setNotice(result.schedule.status === 'unknown' ? 'Schedule outcome unknown. Reconcile the run before taking further action.' : `Bot schedule: ${result.schedule.status}.`)
    } catch (e) {
      if (!(e instanceof ApiError)) setUncertainCaptures(items => [...items, `${workspaceId}:${meetingId}`])
      fail(e)
    } finally { setCaptureApproval(null); setBusy(''); setDetailRevision(n => n + 1) }
  }
  const retryProcessing = async (meetingId: string) => {
    if (!session || busy) return
    const result = await mutate<{ status: string }>('retry-processing', `/api/meetings/${encodeURIComponent(meetingId)}/processing/retry`, 'POST')
    if (result) { setNotice('Processing retry queued.'); setDetailRevision(n => n + 1) }
  }
  const cancelCapture = async (meetingId: string) => {
    if (!session || busy) return
    const workspaceId = session.organization.id
    setBusy('capture'); setError(''); setNotice('')
    try {
      const result = await api<{ cancelled: boolean; stopConfirmed: boolean; stopPending: boolean }>(`/api/meetings/${encodeURIComponent(meetingId)}/capture/cancel`, { method: 'POST', body: JSON.stringify({}) }, session.csrfToken)
      setNotice(result.stopPending ? 'Cancellation requested; recording termination not confirmed. Retry or refresh status.' : result.stopConfirmed ? 'Cancellation requested; recording termination confirmed.' : 'Cancellation requested; recording termination not confirmed. Refresh status.')
    } catch (e) { if (!(e instanceof ApiError)) setUncertainCaptures(items => [...items, `${workspaceId}:${meetingId}`]); fail(e) }
    finally { setBusy(''); setDetailRevision(n => n + 1) }
  }
  const deleteMeeting = async () => {
    if (!session || !selected || !canConfigure || !window.confirm('Delete this meeting? Its recording and notes will be removed from this workspace. Copies in Google Docs, Linear and Slack are not removed.')) return
    const id = selected
    const workspaceId = session.organization.id
    const result = await mutate<{ id: string; status: 'deleting' | 'deleted' }>('delete', `/api/meetings/${encodeURIComponent(id)}`, 'DELETE')
    if (result) {
      setRequestedMeeting(null); setSelected(null); setDetail(null)
      const url = new URL(window.location.href); url.searchParams.delete('meeting'); window.history.replaceState(null, '', url.pathname + url.search + url.hash)
      deletionRequest.current?.abort(); setCheckingDeletion(false)
      setDeletion({ workspaceId, id, status: 'pending' }); refresh()
    }
  }
  const checkDeletion = async () => {
    if (!deletion || deletion.workspaceId !== session?.organization.id || checkingDeletion) return
    const { workspaceId, id } = deletion
    const controller = new AbortController(); deletionRequest.current = controller; setCheckingDeletion(true)
    try {
      const result = await api<{ status: 'stop_pending' | 'cleaning' | 'deleted'; stopPending?: boolean; lastError?: string | null }>(`/api/deletions/${encodeURIComponent(id)}`, { signal: controller.signal })
      if (!controller.signal.aborted) setDeletion(current => current?.workspaceId === workspaceId && current.id === id ? { workspaceId, id, ...result } : current)
    } catch (e) { if (!controller.signal.aborted) fail(e) }
    finally { if (!controller.signal.aborted) setCheckingDeletion(false) }
  }
  const clearInvite = () => { sessionStorage.removeItem('workspace-invite'); setInviteToken('') }
  const switchWorkspace = async (id: string) => {
    if (!session || id === session.organization.id) return
    const result = await mutate<{ switched: boolean; organizationId: string; csrfToken: string }>('switch', `/api/workspaces/${encodeURIComponent(id)}/switch`)
    if (result?.switched) {
      deletionRequest.current?.abort(); setCheckingDeletion(false)
      setOverview(null); setDetail(null); setDetailError(''); setSelected(requestedMeeting); setOptions(null); setPolicy(null); setDiagnostic(null); setCaptureApproval(null); setApproval(null); setNoteApproval(null); setInviteLink(null); setMembers([]); setInvitations([]); setSession(undefined)
      try { const updated = await api<{ user: null } | Session>('/api/session'); setSession(updated.user ? updated as Session : null); setTab('meetings') } catch (e) { setSession(null); fail(e) }
    }
  }
  if (session === undefined) return <div className="center-state">Loading your workspace…</div>
  if (!session) return <main className="login"><div className="login-mark">m<span>.</span></div><div className="login-copy"><p className="eyebrow">A quieter way to follow up</p><h1>Make the meeting<br /><em>mean something.</em></h1><p>Keep the conversation, decisions and next steps together. Connect your calendar to bring your meetings into view.</p><a className="button primary" href="/auth/google/start?purpose=signin">Continue with Google <span aria-hidden="true">↗</span></a>{inviteToken && <p className="helper">You have a workspace invitation. Sign in with the invited Google account to review it. <button className="link-button" onClick={clearInvite}>Cancel invitation</button></p>}<p className="login-foot">Your workspace, in one place.</p>{error && <p role="alert" className="message error">{error}</p>}</div><div className="login-aside" aria-hidden="true"><div className="paper"><span>Meeting notes / 01</span><div className="paper-line long" /><div className="paper-line" /><div className="paper-line short" /><div className="paper-rule" /><div className="paper-label">The important part</div><div className="paper-line long" /><div className="paper-line" /><div className="paper-check">✓ &nbsp; Make space for what comes next.</div></div></div></main>
  return <div className="app-shell">
    <aside className="sidebar"><div className="brand"><div className="brand-mark">m<span>.</span></div><div><strong>Meeting notes</strong><small>Your workspace</small></div></div><div className="workspace"><span className="workspace-icon">{session.organization.name.charAt(0).toUpperCase()}</span><div><label htmlFor="workspace-select">Workspace</label><select id="workspace-select" value={session.organization.id} disabled={!!busy || !workspaces.length} onChange={e => switchWorkspace(e.target.value)}>{!workspaces.some(w => w.id === session.organization.id) && <option value={session.organization.id}>{session.organization.name}</option>}{workspaces.map(w => <option key={w.id} value={w.id}>{w.name}{w.personal ? ' (personal)' : ''}</option>)}</select><small>{session.organization.role}</small></div></div><nav aria-label="Main navigation"><p className="nav-label">Workspace</p>{([['meetings', 'Meetings', IconMeetings], ['settings', 'Summary settings', IconSettings], ['connections', 'Connections', IconConnections], ['workspace', 'Workspace', IconWorkspace]] as const).map(([id, label, Icon]) => <button key={id} className={`nav-item ${tab === id ? 'active' : ''}`} onClick={() => { setTab(id); setError(''); setNotice('') }}><span className="nav-icon" aria-hidden="true"><Icon /></span>{label}</button>)}</nav><div className="sidebar-bottom"><div className="avatar">{session.user.email.charAt(0).toUpperCase()}</div><div className="account"><strong>{session.user.email}</strong><small>Signed in</small></div><button className="icon-button" aria-label="Sign out" title="Sign out" disabled={!!busy} onClick={async () => { const result = await mutate<unknown>('logout', '/api/logout'); if (result !== undefined) { setSession(null); setOverview(null) } }}>↗</button></div></aside>
    <main className="main"><header className="topbar"><span>{session.organization.name}</span><span className="top-divider">/</span><strong>{tab === 'meetings' ? 'Meetings' : tab === 'settings' ? 'Summary settings' : tab === 'connections' ? 'Connections' : 'Workspace'}</strong></header>
      <div className="content">{error && <div className="message error" role="alert">{error}<button aria-label="Dismiss error" onClick={() => setError('')}>×</button></div>}{notice && <div className="message success" role="status">{notice}<button aria-label="Dismiss notice" onClick={() => setNotice('')}>×</button></div>}{canConfigure && deletion?.workspaceId === session.organization.id && <div className="inline-prompt"><div role="status"><strong>{deletion.status === 'deleted' ? 'Cleanup complete.' : 'Hidden. Cleanup pending.'}</strong>{(deletion.stopPending || deletion.status === 'stop_pending') && <p>Recording termination has not been confirmed.</p>}{deletion.status === 'cleaning' && <p>Cleanup is in progress.</p>}{deletion.lastError && <p>Last cleanup error: {deletion.lastError}</p>}</div><div className="invite-actions"><button className="button secondary" disabled={checkingDeletion || !!busy} onClick={checkDeletion}>{checkingDeletion ? 'Checking…' : 'Check cleanup status'}</button><button className="button secondary" onClick={() => { deletionRequest.current?.abort(); setCheckingDeletion(false); setDeletion(null) }}>Dismiss</button></div></div>}
      {inviteToken && <div className="inline-prompt"><div><strong>Workspace invitation</strong><p>Accept only if this invitation was intended for {session.user.email}. Your Google account email must match.</p></div><div className="invite-actions"><button className="button secondary" disabled={!!busy} onClick={clearInvite}>Cancel</button><button className="button primary" disabled={!!busy} onClick={async () => { const result = await mutate<Workspace>('accept-invite', '/api/invitations/accept', 'POST', { token: inviteToken }); if (result) { clearInvite(); setNotice('Invitation accepted. Choose the workspace from the selector.'); setWorkspaceRevision(n => n + 1) } }}>Accept invitation</button></div></div>}
      {!overview ? <div className="page-state">{tab === 'meetings' && requestedMeeting && (detailLoading ? <p>Loading meeting…</p> : detail ? <><p>Opened from meeting link</p><p>Meeting controls are unavailable while the workspace overview cannot be loaded.</p><div className="meeting-detail"><MeetingDetail key={JSON.stringify([session.organization.id, detail.meeting.id, detailRevision])} workspaceId={session.organization.id} detail={detail} workspaceAssistant={detail.effectiveSettings.assistant} models={[]} canConfigure={false} busy={true} policy={null} slackChannel={null} captureUncertain={false} onSchedule={() => {}} onCancelCapture={() => {}} onRefreshCapture={() => {}} onRetryProcessing={() => {}} csrf={session.csrfToken} saveOverride={() => {}} connections={{ google: { connected: false }, drive: { connected: false }, slack: { connected: false }, linear: { connected: false, mcpEnabled: false } }} uncertainNotes={[]} onNoteExport={() => {}} uncertainExports={[]} onApprove={() => {}} /></div></> : detailError ? <p role="alert">{detailError}</p> : null)}{loading ? 'Loading workspace…' : <><p>Workspace could not be loaded.</p><button className="button secondary" onClick={refresh}>Try again</button></>}</div> : tab === 'meetings' ? <><div className="page-heading"><div><p className="eyebrow">Your workspace / Meetings</p><h1>Meetings<span className="heading-dot">.</span></h1><p>Conversations, captured and ready to revisit.</p></div>{canConfigure && <button className="button secondary" disabled={!!busy} onClick={async () => { const result = await mutate<Record<string, number>>('sync', '/api/calendar/sync'); if (result) { setNotice(`Calendar sync complete${Object.keys(result).length ? `: ${Object.entries(result).map(([key, value]) => `${value} ${key}`).join(', ')}` : '.'}`); refresh() } }}>{busy === 'sync' ? 'Syncing…' : '↻  Sync calendar'}</button>}</div>
        {!overview.connections.google.connected && <div className="inline-prompt"><div><strong>Bring your meetings into view</strong><p>Connect Google Calendar to find your meetings.</p></div>{isOwner && <a className="text-link" href="/auth/google/start?purpose=calendar">Connect calendar ↗</a>}</div>}
        <UpcomingMeetings key={session.organization.id} connected={overview.connections.google.connected} editable={!!canConfigure} owner={session.organization.role === 'owner'} csrf={session.csrfToken} revision={revision} onSelect={id => { setRequestedMeeting(null); setSelected(id); const url = new URL(window.location.href); url.searchParams.delete('meeting'); window.history.replaceState(null, '', url.pathname + url.search + url.hash) }} />
        <div className="meeting-layout"><LibraryPanel key={session.organization.id} workspaceId={session.organization.id} revision={revision} selected={selected} onSelect={id => { setRequestedMeeting(null); setSelected(id); const url = new URL(window.location.href); url.searchParams.delete('meeting'); window.history.replaceState(null, '', url.pathname + url.search + url.hash); setNotice(''); setError('') }} /><section className="meeting-detail" aria-label="Meeting details">{detail && detail.meeting.id === selected && canConfigure && <div className="meeting-management"><button className="button small secondary" disabled={!!busy} onClick={deleteMeeting}>Delete meeting</button></div>}{detailLoading ? <div className="detail-empty">Loading meeting…</div> : detail ? <>{requestedMeeting && <p className="meeting-link-banner">Opened from meeting link</p>}<MeetingDetail key={JSON.stringify([session.organization.id, detail.meeting.id, detailRevision])} workspaceId={session.organization.id} detail={detail} workspaceAssistant={overview.settings.assistant} models={overview.models} canConfigure={!!canConfigure} busy={!!busy} policy={policy} captureUncertain={uncertainCaptures.includes(`${session.organization.id}:${detail.meeting.id}`)} onSchedule={() => { lastFocus.current = document.activeElement as HTMLElement; setCaptureApproval({ workspaceId: session.organization.id, meetingId: detail.meeting.id, generation: detail.meeting.generation, title: detail.meeting.title || 'Untitled meeting' }) }} onCancelCapture={() => cancelCapture(detail.meeting.id)} onRefreshCapture={() => setDetailRevision(n => n + 1)} onRetryProcessing={() => retryProcessing(detail.meeting.id)} csrf={session.csrfToken} saveOverride={saveOverride} connections={overview.connections} uncertainNotes={uncertainNotes} slackChannel={overview.settings.slackChannel} onNoteExport={(kind, retryFailed) => { lastFocus.current = document.activeElement as HTMLElement; setNoteApproval({ kind, channel: overview.settings.slackChannel, meetingId: detail.meeting.id, generation: detail.meeting.generation, revision: detail.revision, usesDoc: overview.connections.drive.connected, retryFailed }) }} uncertainExports={uncertainExports} onApprove={(index, retryFailed) => { lastFocus.current = document.activeElement as HTMLElement; setApproval({ meetingId: detail.meeting.id, generation: detail.meeting.generation, revision: detail.revision, index, text: detail.summary?.actions?.[index]?.text ?? '', retryFailed }) }} /></> : detailError ? <div className="detail-empty" role="alert">{detailError}</div> : <div className="detail-empty"><span className="empty-symbol"><IconEmptyMark /></span><h2>Select a meeting</h2><p>Its summary and transcript will appear here.</p></div>}</section></div></> : tab === 'settings' ? <><div className="page-heading"><div><p className="eyebrow">Workspace / Defaults</p><h1>Summary settings<span className="heading-dot">.</span></h1><p>Set the starting point for every meeting in your organization.</p></div></div><SettingsForm key={revision} settings={overview.settings} models={overview.models} options={options} editable={!!canConfigure} busy={!!busy} onSave={saveSettings} tools={diagnostic?.connected ? diagnostic.tools : []} onApproveTools={async (names, audience) => { const result = await mutate<unknown>('assistant-tools', '/api/assistant/tools/approve', 'POST', { tools: names.map(name => ({ name, effect: 'read' })), toolDataAudience: audience }); return result !== undefined }} /><CapturePolicyForm key={`policy-${session.organization.id}`} policy={policy} editable={!!canConfigure} busy={!!busy} onSave={async value => { const result = await mutate<{ policy: CapturePolicy }>('policy', '/api/capture/policy', 'PUT', value); if (result) { setPolicy(result.policy); setNotice('Meeting bot policy saved.') } }} /></> : tab === 'workspace' ? <><WorkspacePanel session={session} members={members} invitations={invitations} busy={!!busy} inviteLink={inviteLink} onCreate={async name => { const result = await mutate<{ workspace: Workspace }>('create-workspace', '/api/workspaces', 'POST', { name }); if (result) { setNotice('Workspace created. Choose it from the selector.'); setWorkspaceRevision(n => n + 1) } }} onInvite={async (email, role) => { const result = await mutate<{ inviteUrl: string; expiresAt: string }>('invite', `/api/workspaces/${encodeURIComponent(session.organization.id)}/invitations`, 'POST', { email, role }); if (result) { setInviteLink(result); setWorkspaceRevision(n => n + 1) } }} onRemoveInvite={async id => { const result = await mutate<unknown>('remove-invite', `/api/workspaces/${encodeURIComponent(session.organization.id)}/invitations/${encodeURIComponent(id)}`, 'DELETE'); if (result !== undefined) setWorkspaceRevision(n => n + 1) }} onRemoveMember={async id => { const result = await mutate<unknown>('remove-member', `/api/workspaces/${encodeURIComponent(session.organization.id)}/members/${encodeURIComponent(id)}`, 'DELETE'); if (result !== undefined) setWorkspaceRevision(n => n + 1) }} onTransfer={async id => { const result = await mutate<unknown>('transfer', `/api/workspaces/${encodeURIComponent(session.organization.id)}/transfer`, 'POST', { userId: id }); if (result !== undefined) { setNotice('Ownership transferred. Refreshing your session.'); try { const updated = await api<Session>('/api/session'); setSession(updated); setWorkspaceRevision(n => n + 1) } catch (e) { fail(e) } } }} /><OperationsPanel key={`operations-${session.organization.id}`} csrf={session.csrfToken} editable={!!canConfigure} />{canConfigure && <RetentionForm key={`retention-${session.organization.id}`} retention={retention} busy={!!busy} onSave={async value => { const result = await mutate<Retention>('retention', '/api/retention', 'PUT', value); if (result) { setRetention(result); setNotice('Retention settings saved.') } }} />}</> : <><div className="page-heading"><div><p className="eyebrow">Workspace / Integrations</p><h1>Connections<span className="heading-dot">.</span></h1><p>Manage where meetings come from and where actions go.</p></div></div><div className="connection-list"><Connection name="Google Calendar" initial="G" description="Find meetings on your calendar and keep your workspace up to date." connected={overview.connections.google.connected} canConfigure={!!isOwner} busy={!!busy} connectUrl="/auth/google/start?purpose=calendar" onDisconnect={async () => { const result = await mutate<unknown>('google', '/api/connections/google/disconnect'); if (result !== undefined) { setNotice('Google Calendar disconnected.'); refresh() } }} /><Connection name="Google Drive" initial="D" description="Save meeting notes as Google Docs in your Drive." connected={overview.connections.drive.connected} canConfigure={!!isOwner} busy={!!busy} connectUrl="/auth/google_drive/start" onDisconnect={async () => { const result = await mutate<unknown>('drive', '/api/connections/google_drive/disconnect'); if (result !== undefined) { setNotice('Google Drive disconnected.'); refresh() } }} /><Connection name="Slack" initial="S" description={overview.connections.slack.teamName ? `Post notes links to ${overview.connections.slack.teamName}. Slack is not used for sign-in.` : 'Post notes links to a Slack channel. Slack is not used for sign-in.'} connected={overview.connections.slack.connected} canConfigure={!!isOwner} busy={!!busy} connectUrl="/auth/slack/start" onDisconnect={async () => { const result = await mutate<unknown>('slack', '/api/connections/slack/disconnect'); if (result !== undefined) { setNotice('Slack disconnected.'); refresh() } }} /><Connection name="Linear" initial="L" description="Export approved action items as issues in your Linear workspace." connected={overview.connections.linear.connected} canConfigure={!!isOwner} busy={!!busy} connectUrl="/auth/linear/start" onDisconnect={async () => { const result = await mutate<unknown>('linear', '/api/connections/linear/disconnect'); if (result !== undefined) { setNotice('Linear disconnected.'); setDiagnostic(null); refresh() } }} />{overview.connections.linear.connected && <div className="diagnostic"><div><strong>Linear MCP diagnostic</strong><p>Check the connection and discover available tools. This does not run a tool or change Linear.</p><span className="muted">MCP {overview.connections.linear.mcpEnabled ? 'enabled' : 'not enabled'}</span></div>{canConfigure && <button className="button secondary" disabled={!!busy || !overview.connections.linear.mcpEnabled} onClick={async () => { const result = await mutate<{ connected: boolean; tools: string[] }>('mcp', '/api/linear/mcp/test'); if (result) setDiagnostic(result) }}>{busy === 'mcp' ? 'Checking…' : 'Test connection'}</button>}{diagnostic && <div className="diagnostic-result" role="status"><strong>{diagnostic.connected ? 'Connected' : 'Not connected'}</strong><p>{diagnostic.tools.length ? `Available tools: ${diagnostic.tools.join(', ')}` : 'No tools discovered.'}</p></div>}</div>}</div></>}
      </div></main>
    <dialog ref={captureDialog} onCancel={e => { e.preventDefault(); if (!busy) setCaptureApproval(null) }} onClose={() => { if (captureApproval) setCaptureApproval(null) }} aria-labelledby="capture-approval-title"><div className="dialog-content"><p className="eyebrow">Confirm schedule</p><h2 id="capture-approval-title">Schedule bot?</h2><p>Schedule the bot for {captureApproval?.title}.</p><p>The browser starts automatically near the meeting. Host admission and recording activation remain operator-assisted. This policy acknowledgement does not replace permission from all participants.</p><div className="dialog-actions"><button className="button secondary" disabled={!!busy} onClick={() => setCaptureApproval(null)}>Cancel</button><button className="button primary" disabled={!!busy} onClick={scheduleCapture}>{busy === 'capture' ? 'Scheduling…' : 'Confirm schedule'}</button></div></div></dialog>
    <dialog ref={noteDialog} onCancel={e => { e.preventDefault(); if (!busy) setNoteApproval(null) }} onClose={() => { if (noteApproval !== null) setNoteApproval(null) }} aria-labelledby="note-approval-title"><div className="dialog-content"><p className="eyebrow">Confirm export</p><h2 id="note-approval-title">{noteApproval?.retryFailed ? 'Retry failed export?' : noteApproval?.kind === 'google-doc' ? 'Save to Google Docs?' : 'Post link to Slack?'}</h2>{noteApproval?.kind === 'google-doc' ? <p>A document will be created in the connected Google Drive root. This does not change its sharing permissions.</p> : <p>A {noteApproval?.usesDoc ? 'Google Doc' : 'private platform notes'} link will be posted to channel {noteApproval?.channel ?? 'configured by a workspace admin'}. Everyone with access to that channel can see the link. Drive sharing permissions will not be changed; recipients need permission to open the notes.</p>}<p>Selected revision {noteApproval?.revision}.</p><div className="dialog-actions"><button className="button secondary" disabled={!!busy} onClick={() => setNoteApproval(null)}>Cancel</button><button className="button primary" disabled={!!busy} onClick={exportNote}>{busy ? 'Working…' : noteApproval?.kind === 'google-doc' ? 'Save document' : 'Post link'}</button></div></div></dialog>
    <dialog ref={dialog} onCancel={e => { e.preventDefault(); if (!busy) setApproval(null) }} onClose={() => { if (approval !== null) setApproval(null) }} aria-labelledby="approval-title"><div className="dialog-content"><p className="eyebrow">Explicit approval</p><h2 id="approval-title">{approval?.retryFailed ? 'Retry failed Linear export?' : 'Create a Linear issue?'}</h2><p>This will export the following action to your configured Linear destination.</p><blockquote>{approval?.text}</blockquote><p>Current selection: revision {approval?.revision}. Only approve an action you want to send to Linear.</p><div className="dialog-actions"><button className="button secondary" disabled={!!busy} onClick={() => setApproval(null)}>Cancel</button><button className="button primary" disabled={!!busy} onClick={approve}>{busy === 'approve' ? 'Creating…' : 'Approve and create issue'}</button></div></div></dialog>
  </div>
}

createRoot(document.getElementById('root')!).render(<App />)
