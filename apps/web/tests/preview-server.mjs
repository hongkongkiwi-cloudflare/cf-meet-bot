// Synthetic local fixture for browser verification. Never used by the production app.
import { createServer } from 'node:http'

const meetingId = 'synthetic-meeting-1'
const generation = 1
let signedIn = true
let currentWorkspaceId = 'synthetic-org'
const workspaces = [{ id: 'synthetic-org', name: 'Synthetic fixture workspace', role: 'owner', personal: true }]
let members = [{ id: 'synthetic-user', email: 'synthetic@example.test', role: 'owner' }, { id: 'synthetic-member', email: 'member@example.test', role: 'member' }]
let invitations = []
const fixtureSession = () => ({ user: { id: 'synthetic-user', email: 'synthetic@example.test' }, organization: { id: currentWorkspaceId, name: workspaces.find(workspace => workspace.id === currentWorkspaceId).name, role: workspaces.find(workspace => workspace.id === currentWorkspaceId).role }, csrfToken: 'synthetic-csrf' })
let settings = {
  model: '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
  prompt: 'Summarize the discussion and identify decisions and next steps.',
  language: 'English',
  linear: { teamId: 'team-1', projectId: 'project-1', assigneeId: null, labelIds: ['label-1'], mcpEnabled: true },
  assistant: { notesEnabled: true, liveEnabled: false, livePrompt: 'Answer explicit questions using synthetic context.', audience: 'private', toolNames: [] },
}
let overrides = {}
let connections = { google: { connected: true }, drive: { connected: true }, slack: { connected: true, teamName: 'Synthetic fixture team' }, linear: { connected: true, mcpEnabled: true, mcpStatus: 'untested' } }
let noteExports = { googleDoc: null, slack: [] }
let exports = []
let revision = 0
let segments = [{ id: 'segment-1', startMs: 0, endMs: 6000, speaker: 'Synthetic speaker', text: 'This is a synthetic transcript for interface verification.' }]
let summary = { overview: 'Synthetic fixture: the team discussed a sample plan.', decisions: [{ text: 'Use the sample plan.', evidence: 'Synthetic speaker, 0:00' }], actions: [{ text: 'Prepare a synthetic follow-up.', evidence: 'Synthetic speaker, 0:00', owner: 'Synthetic person', due: '2026-11-20' }] }
const revisions = new Map()
let limits = { capture_seconds: 3600, transcription_seconds: 3600, summary_requests: 100, assistant_requests: 100 }
const calls = []
const meeting = { id: meetingId, title: 'Synthetic fixture: planning discussion', startTime: '2026-11-12T09:30:00Z', status: 'ready', calendarStatus: 'confirmed', lifecycleStatus: 'active', joinable: false, rescheduled: false, meetUrl: null, generation }
let calendarPreferences = { lookaheadDays: 30, reminderMinutes: 10 }
const policies = new Map()
const schedules = new Map()
const retentions = new Map()
const deletions = new Map()
const rsvpSettings = new Map()
const cancelledMeeting = { id: 'synthetic-cancelled', title: 'Synthetic fixture: cancelled meeting', startTime: new Date(Date.now() + 60 * 60_000).toISOString(), endTime: new Date(Date.now() + 120 * 60_000).toISOString(), status: 'ready', calendarStatus: 'cancelled', lifecycleStatus: 'cancelled', joinable: false, rescheduled: false, meetUrl: null, generation: 1 }
const upcomingMeeting = { id: 'synthetic-upcoming', title: 'Synthetic fixture: upcoming planning meeting', startTime: new Date(Date.now() - 5 * 60_000).toISOString(), endTime: new Date(Date.now() + 65 * 60_000).toISOString(), status: 'confirmed', calendarStatus: 'confirmed', lifecycleStatus: 'active', joinable: true, rescheduled: false, meetUrl: 'https://meet.google.com/abc-defg-hij', generation: 1 }
const options = {
  teams: [{ id: 'team-1', name: 'Synthetic team' }],
  projects: [{ id: 'project-1', name: 'Synthetic project' }],
  assignees: [{ id: 'person-1', name: 'Synthetic person' }],
  labels: [{ id: 'label-1', name: 'Synthetic label' }],
}
const json = (response, status, value) => { response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); response.end(JSON.stringify(value)) }
const readBody = async request => {
  let body = ''
  for await (const chunk of request) body += chunk
  return body ? JSON.parse(body) : {}
}

createServer(async (request, response) => {
  const url = new URL(request.url, 'http://127.0.0.1:8788')
  const path = url.pathname
  if (path.startsWith('/auth/')) {
    response.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' })
    response.end('Synthetic fixture: OAuth is not configured and no external connection is made.')
    return
  }
  if (path === '/api/session' && request.method === 'GET') {
    json(response, 200, signedIn ? fixtureSession() : { user: null })
    return
  }
  if (!signedIn) { json(response, 401, { error: 'Synthetic fixture session ended.' }); return }
  if (request.method !== 'GET' && request.headers['x-csrf-token'] !== 'synthetic-csrf') { json(response, 403, { error: 'Invalid fixture CSRF token.' }); return }
  try {
    const body = request.method === 'GET' ? null : await readBody(request)
    if (request.method !== 'GET') calls.push({ method: request.method, path, body })
    if (path === '/api/workspaces' && request.method === 'GET') return json(response, 200, { workspaces, currentWorkspaceId })
    if (path === '/api/workspaces' && request.method === 'POST') { const workspace = { id: `synthetic-org-${workspaces.length + 1}`, name: `Synthetic fixture: ${body.name}`, role: 'owner', personal: false }; workspaces.push(workspace); return json(response, 200, { workspace }) }
    const workspaceRoute = path.match(/^\/api\/workspaces\/([^/]+)\/(switch|members|invitations|transfer)(?:\/([^/]+))?$/)
    if (workspaceRoute) {
      const [, id, action, target] = workspaceRoute
      if (action === 'switch' && request.method === 'POST' && workspaces.some(workspace => workspace.id === id)) { currentWorkspaceId = id; return json(response, 200, { switched: true, organizationId: id, csrfToken: 'synthetic-csrf' }) }
      if (action === 'members' && request.method === 'GET') return json(response, 200, { members, invitations })
      if (action === 'members' && target && request.method === 'DELETE') { members = members.filter(member => member.id !== target); return json(response, 200, { removed: true }) }
      if (action === 'invitations' && !target && request.method === 'POST') { const invite = { id: `synthetic-invite-${invitations.length + 1}`, email: body.email, role: body.role, expiresAt: '2030-01-01T00:00:00Z' }; invitations.push(invite); return json(response, 200, { ...invite, inviteUrl: 'http://127.0.0.1:5173/?invite=synthetic-token', emailSent: false }) }
      if (action === 'invitations' && target && request.method === 'DELETE') { invitations = invitations.filter(invite => invite.id !== target); return json(response, 200, { revoked: true }) }
      if (action === 'transfer' && request.method === 'POST') { members = members.map(member => ({ ...member, role: member.id === body.userId ? 'owner' : member.id === 'synthetic-user' ? 'admin' : member.role })); workspaces.find(workspace => workspace.id === id).role = 'admin'; return json(response, 200, { transferred: true }) }
    }
    if (path === '/api/invitations/accept' && request.method === 'POST') { if (body.token !== 'synthetic-token') return json(response, 400, { error: 'Synthetic fixture invitation is invalid or expired.' }); return json(response, 200, workspaces[0]) }
    if (path === '/api/retention' && request.method === 'GET') return json(response, 200, retentions.get(currentWorkspaceId) ?? { audioDays: 30, resultDays: 365 })
    if (path === '/api/retention' && request.method === 'PUT') { if (!['owner', 'admin'].includes(fixtureSession().organization.role)) return json(response, 403, { error: 'Only owners and admins can change retention.' }); if (![body.audioDays, body.resultDays].every(value => Number.isInteger(value) && value >= 0 && value <= 3650)) return json(response, 400, { error: 'Invalid retention settings.' }); retentions.set(currentWorkspaceId, body); return json(response, 200, body) }
    if (path === '/api/operations' && request.method === 'GET') return json(response, 200, { limits, used: { capture_seconds: 0, transcription_seconds: 0, summary_requests: 0, assistant_requests: 0 }, pendingJobs: 0, failedJobs: 0, pendingDeletions: [...deletions.values()].filter(item => item.status !== 'deleted').length })
    if (path === '/api/operations/failures' && request.method === 'GET') return json(response, 200, { failures: [] })
    if (path === '/api/operations/audit' && request.method === 'GET') return json(response, 200, { events: [] })
    if (path === '/api/operations/limits' && request.method === 'PUT') {
      if (!['owner', 'admin'].includes(fixtureSession().organization.role)) return json(response, 403, { error: 'Only owners and admins can change limits.' })
      if (Object.keys(body).length !== 4 || Object.keys(limits).some(key => !Number.isInteger(body[key]) || body[key] < 0 || body[key] > 1000000000)) return json(response, 400, { error: 'Invalid usage limits.' })
      limits = body; return json(response, 200, limits)
    }
    if (path === `/api/meetings/${meetingId}/revisions` && request.method === 'POST') {
      if (!['owner', 'admin'].includes(fixtureSession().organization.role)) return json(response, 403, { error: 'Only owners and admins can edit notes.' })
      const previous = revisions.get(body.idempotencyKey)
      if (previous) return JSON.stringify(previous.body) === JSON.stringify(body) ? json(response, 200, previous.result) : json(response, 409, { error: 'Idempotency key belongs to another request.' })
      if (body.expectedGeneration !== generation || body.expectedRevision !== revision) return json(response, 409, { error: 'Meeting revision changed.' })
      if (!Array.isArray(body.edits) || typeof body.regenerateSummary !== 'boolean' || typeof body.idempotencyKey !== 'string') return json(response, 400, { error: 'Invalid synthetic revision.' })
      segments = segments.map(segment => { const edit = body.edits.find(item => item.segmentId === segment.id); return edit ? { ...segment, ...(Object.hasOwn(edit, 'text') ? { text: edit.text } : {}), ...(Object.hasOwn(edit, 'speaker') ? { speaker: edit.speaker } : {}) } : segment })
      if (body.regenerateSummary) summary = { ...summary, overview: 'Synthetic fixture: summary regenerated from the synthetic transcript.' }
      revision++; const result = { revision, status: 'ready' }; revisions.set(body.idempotencyKey, { body, result }); return json(response, 200, result)
    }
    if (path === '/api/meetings' && request.method === 'GET') {
      const q = (url.searchParams.get('q') ?? '').toLowerCase()
      const limit = Math.max(1, Math.min(25, Number(url.searchParams.get('limit')) || 25))
      const offset = Number(url.searchParams.get('cursor')) || 0
      const items = [meeting, upcomingMeeting, cancelledMeeting].filter(item => !deletions.has(`${currentWorkspaceId}:${item.id}`) && item.title.toLowerCase().includes(q) && (!url.searchParams.get('status') || item.status === url.searchParams.get('status')))
      return json(response, 200, { meetings: items.slice(offset, offset + limit), nextCursor: offset + limit < items.length ? String(offset + limit) : null })
    }
    const deletionRoute = path.match(/^\/api\/deletions\/([^/]+)$/)
    if (deletionRoute && request.method === 'GET') { const value = deletions.get(`${currentWorkspaceId}:${decodeURIComponent(deletionRoute[1])}`); return value ? json(response, 200, value) : json(response, 404, { error: 'Synthetic deletion not found.' }) }
    const meetingRoute = path.match(/^\/api\/meetings\/([^/]+)$/)
    if (meetingRoute && request.method === 'DELETE') {
      const id = decodeURIComponent(meetingRoute[1])
      if (!['owner', 'admin'].includes(fixtureSession().organization.role)) return json(response, 403, { error: 'Only owners and admins can delete meetings.' })
      if (![meeting, upcomingMeeting, cancelledMeeting].some(item => item.id === id)) return json(response, 404, { error: 'Synthetic meeting not found.' })
      deletions.set(`${currentWorkspaceId}:${id}`, { status: 'cleaning', stopPending: false, lastError: null }); return json(response, 202, { id, status: 'deleting' })
    }
    if (meetingRoute && deletions.has(`${currentWorkspaceId}:${decodeURIComponent(meetingRoute[1])}`)) return json(response, 404, { error: 'Synthetic meeting not found.' })
    const downloadRoute = path.match(/^\/api\/meetings\/([^/]+)\/download\/(markdown|json|vtt|srt)$/)
    if (downloadRoute && request.method === 'GET') {
      if (decodeURIComponent(downloadRoute[1]) !== meetingId || deletions.has(`${currentWorkspaceId}:${meetingId}`)) return json(response, 404, { error: 'Synthetic notes not found.' })
      const format = downloadRoute[2]
      const content = format === 'json' ? JSON.stringify({ synthetic: true, text: 'Synthetic fixture notes' }) : format === 'vtt' ? 'WEBVTT\n\n00:00:00.000 --> 00:00:06.000\nSynthetic fixture transcript.\n' : format === 'srt' ? '1\n00:00:00,000 --> 00:00:06,000\nSynthetic fixture transcript.\n' : '# Synthetic fixture notes\n'
      response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': `attachment; filename="synthetic-notes.${format === 'markdown' ? 'md' : format}"` }); response.end(content); return
    }
    if (path === '/api/capture/policy' && request.method === 'GET') return json(response, 200, { policy: policies.get(currentWorkspaceId) ?? { enabled: false, botEmail: '', consentAcknowledged: false } })
    if (path === '/api/capture/policy' && request.method === 'PUT') { policies.set(currentWorkspaceId, body); return json(response, 200, { policy: body }) }
    if (path === `/api/meetings/${upcomingMeeting.id}/capture/schedule` && request.method === 'POST') {
      const policy = policies.get(currentWorkspaceId)
      if (!policy?.enabled || !policy.consentAcknowledged || policy.botEmail !== 'bot@example.test') return json(response, 400, { error: 'Enable the policy and invite bot@example.test to this synthetic meeting.' })
      const schedule = { id: 'synthetic-schedule', meetingId: upcomingMeeting.id, revision: 1, status: 'dispatched', runId: '11111111-1111-4111-8111-111111111111', generation: 1, dueAt: upcomingMeeting.startTime, eventStart: upcomingMeeting.startTime, meetUrl: upcomingMeeting.meetUrl }
      schedules.set(currentWorkspaceId, schedule); return json(response, 200, { schedule })
    }
    if (path === `/api/meetings/${upcomingMeeting.id}/capture/status` && request.method === 'GET') { const schedule = schedules.get(currentWorkspaceId); if (!schedule) return json(response, 404, { error: 'No synthetic capture.' }); return json(response, 200, { phase: schedule.status, mode: 'synthetic', run_id: 'synthetic-run', message: 'Synthetic fixture status, not a live bot.' }) }
    if (path === `/api/meetings/${upcomingMeeting.id}/capture/screenshot` && request.method === 'GET') return json(response, 404, { error: 'Synthetic fixture has no browser screenshot.' })
    if (path === `/api/meetings/${upcomingMeeting.id}/capture/operator-action` && request.method === 'POST') return json(response, 409, { error: 'Synthetic fixture has no browser to control.' })
    if (path === `/api/meetings/${upcomingMeeting.id}/capture/activate` && request.method === 'POST') return json(response, 409, { error: 'Synthetic fixture cannot record.' })
    if (path === `/api/meetings/${upcomingMeeting.id}/capture/finish` && request.method === 'POST') return json(response, 409, { error: 'Synthetic fixture has no capture to finish.' })
    if (path === `/api/meetings/${upcomingMeeting.id}/capture/cancel` && request.method === 'POST') { const schedule = schedules.get(currentWorkspaceId); if (schedule) { schedule.status = 'cancelled'; schedule.stopPending = true; schedule.stopConfirmed = false } return json(response, 200, { cancelled: !!schedule, stopConfirmed: false, stopPending: !!schedule }) }
    if (path === '/api/overview' && request.method === 'GET') return json(response, 200, { meetings: [meeting], connections, settings, models: [{ id: settings.model, label: 'Llama 3.3 70B' }] })
    if (path === `/api/meetings/${meetingId}` && request.method === 'GET') return json(response, 200, {
      meeting, revision, captureSchedule: null, effectiveSettings: { ...settings, ...overrides, assistant: { ...settings.assistant, ...overrides.assistant } }, overrideSettings: overrides,
      transcript: { segments }, summary, exports, noteExports,
    })
    if (path === '/api/assistant/tools/approve' && request.method === 'POST') { if (!Array.isArray(body.tools) || body.tools.some(tool => !['get_issue', 'list_issues'].includes(tool.name) || tool.effect !== 'read') || !['private', 'meeting'].includes(body.toolDataAudience)) return json(response, 400, { error: 'Invalid synthetic approval.' }); return json(response, 200, { ...body, approvalVersion: 1 }) }
    if (path === `/api/meetings/${upcomingMeeting.id}/assistant` && request.method === 'POST') { if (body.runId !== schedules.get(currentWorkspaceId)?.runId || body.transport !== 'private_web') return json(response, 409, { error: 'Synthetic active run required.' }); if (!(overrides.assistant?.liveEnabled ?? settings.assistant.liveEnabled)) return json(response, 200, { status: 'ignored' }); return json(response, 200, { status: 'replied', reply: 'Synthetic fixture answer. No provider was contacted.' }) }
    if (path === `/api/meetings/${meetingId}/audio` && request.method === 'GET') { if (url.searchParams.has('part')) return json(response, 410, { error: 'Synthetic recording expired.' }); return json(response, 200, { format: { sampleRate: 16000, channels: 1, encoding: 'pcm_s16le' }, totalSamples: 16000, parts: [{ seq: 0, startSample: 0, sampleCount: 16000, url: `/api/meetings/${meetingId}/audio?part=0` }] }) }
    if (path === '/api/linear/options' && request.method === 'GET') return json(response, 200, options)
    if (path === '/api/fixture/calls' && request.method === 'GET') return json(response, 200, { calls })
    if (path === '/api/settings' && request.method === 'POST') { settings = body; connections.linear.mcpEnabled = body.linear.mcpEnabled; return json(response, 200, settings) }
    if (/^\/api\/meetings\/[^/]+\/settings$/.test(path) && request.method === 'PUT') { for (const [key, value] of Object.entries(body)) { if (key === 'assistant' && value && typeof value === 'object') { const assistant = { ...overrides.assistant }; for (const [field, item] of Object.entries(value)) { if (item === null) delete assistant[field]; else assistant[field] = item } overrides.assistant = assistant } else if (value === null) delete overrides[key]; else overrides[key] = value } return json(response, 200, { effectiveSettings: { ...settings, ...overrides, assistant: { ...settings.assistant, ...overrides.assistant } }, overrideSettings: overrides }) }
    if (path === '/api/calendar/rsvp' && request.method === 'GET') return json(response, 200, rsvpSettings.get(currentWorkspaceId) ?? { enabled: false, writePermissionGranted: false, version: null })
    if (path === '/api/calendar/rsvp' && request.method === 'PUT') {
      if (fixtureSession().organization.role !== 'owner') return json(response, 403, { error: 'Only the workspace owner can change RSVP settings.' })
      if (typeof body.enabled !== 'boolean') return json(response, 400, { error: 'Invalid RSVP settings.' })
      const current = rsvpSettings.get(currentWorkspaceId) ?? { enabled: false, writePermissionGranted: false, version: null }
      if (body.enabled && !current.writePermissionGranted) return json(response, 409, { error: 'Reconnect Google with calendar RSVP permission first' })
      const next = { ...current, enabled: body.enabled, version: 'synthetic-version' }; rsvpSettings.set(currentWorkspaceId, next); return json(response, 200, next)
    }
    if (path === '/api/calendar/upcoming' && request.method === 'GET') return json(response, 200, { ...calendarPreferences, meetings: connections.google.connected ? [upcomingMeeting] : [] })
    if (path === '/api/calendar/settings' && request.method === 'POST') { if (!Number.isInteger(body.lookaheadDays) || body.lookaheadDays < 1 || body.lookaheadDays > 90 || !Number.isInteger(body.reminderMinutes) || body.reminderMinutes < 0 || body.reminderMinutes > 60) return json(response, 400, { error: 'Invalid calendar preferences.' }); calendarPreferences = body; return json(response, 200, { saved: true }) }
    if (path === `/api/meetings/${cancelledMeeting.id}` && request.method === 'GET') return json(response, 200, { meeting: cancelledMeeting, revision: 0, captureSchedule: null, effectiveSettings: settings, overrideSettings: null, transcript: null, summary: null, exports: [], noteExports: { googleDoc: null, slack: [] } })
    if (path === `/api/meetings/${upcomingMeeting.id}` && request.method === 'GET') return json(response, 200, { meeting: upcomingMeeting, revision: 0, captureSchedule: schedules.get(currentWorkspaceId) ?? null, effectiveSettings: { ...settings, ...overrides, assistant: { ...settings.assistant, ...overrides.assistant } }, overrideSettings: overrides, transcript: null, summary: null, exports: [], noteExports: { googleDoc: null, slack: [] } })
    if (path === '/api/calendar/sync' && request.method === 'POST') return json(response, 200, { synced: 1 })
    if (path === '/api/linear/mcp/test' && request.method === 'POST') { connections.linear.mcpStatus = 'connected'; return json(response, 200, { connected: true, tools: ['get_issue', 'list_issues'] }) }
    if (path === '/api/exports/reconcile' && request.method === 'POST') {
      if (!['owner', 'admin'].includes(fixtureSession().organization.role)) return json(response, 403, { error: 'Only owners and admins can reconcile exports.' })
      if (!['linear', 'google-doc', 'slack'].includes(body.kind) || typeof body.operationKey !== 'string') return json(response, 400, { error: 'Invalid synthetic reconciliation request.' })
      return json(response, 200, { status: 'unknown', externalFound: null, reason: 'unavailable' })
    }
    if (path === `/api/meetings/${meetingId}/actions/0/approve` && request.method === 'POST') {
      if (body.generation !== generation || body.revision !== revision) return json(response, 409, { error: 'Synthetic fixture notes changed.' })
      exports = [{ actionIndex: 0, status: 'created' }]
      return json(response, 200, { status: 'created' })
    }
    if (path === `/api/meetings/${meetingId}/export/google-doc` && request.method === 'POST') { if (body.generation !== generation || body.revision !== revision) return json(response, 409, { error: 'Synthetic fixture notes changed.' }); if (body.retryFailed && noteExports.googleDoc?.status !== 'failed') return json(response, 409, { error: 'Synthetic fixture has no failed document export to retry.' }); noteExports.googleDoc = { status: 'succeeded' }; return json(response, 200, noteExports.googleDoc) }
    if (path === `/api/meetings/${meetingId}/export/slack` && request.method === 'POST') { if (body.generation !== generation || body.revision !== revision) return json(response, 409, { error: 'Synthetic fixture notes changed.' }); if (body.retryFailed && !noteExports.slack.some(item => item.channelId === body.channelId && item.status === 'failed')) return json(response, 409, { error: 'Synthetic fixture has no failed Slack export to retry.' }); const result = { channelId: body.channelId, status: 'succeeded' }; noteExports.slack = noteExports.slack.filter(item => item.channelId !== body.channelId); noteExports.slack.push(result); return json(response, 200, result) }
    if (path === '/api/connections/google_drive/disconnect' && request.method === 'POST') { connections.drive.connected = false; return json(response, 200, { disconnected: true }) }
    if (path === '/api/connections/slack/disconnect' && request.method === 'POST') { connections.slack.connected = false; return json(response, 200, { disconnected: true }) }
    if (path === '/api/connections/google/disconnect' && request.method === 'POST') { connections.google.connected = false; return json(response, 200, { disconnected: true }) }
    if (path === '/api/connections/linear/disconnect' && request.method === 'POST') { connections.linear.connected = false; return json(response, 200, { disconnected: true }) }
    if (path === '/api/logout' && request.method === 'POST') { signedIn = false; return json(response, 200, { loggedOut: true }) }
    return json(response, 404, { error: 'Synthetic fixture endpoint not found.' })
  } catch {
    return json(response, 400, { error: 'Invalid synthetic fixture request.' })
  }
}).listen(Number(process.env.PORT ?? 8788), '127.0.0.1', function () { console.log(`Synthetic fixture server listening on http://127.0.0.1:${this.address().port}`) })
