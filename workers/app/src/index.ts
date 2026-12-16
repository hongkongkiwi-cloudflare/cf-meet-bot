import { listMeetingPage, exportMeetingNotes } from "./meeting-library.ts";
import { requestMeetingDeletion, getRetentionPolicy, saveRetentionPolicy, sweepMeetingDeletions, sweepOrphanAttempts, sweepRetention } from "./meeting-governance.ts";
import type { GovernanceEnv } from "./meeting-governance.ts";
import { serveMeetingAudio } from "./meeting-audio.ts";
import { syncConnectedCalendars } from "./calendar-incremental.ts";
import { approveWorkspaceTools, runAssistantEvent } from "./assistant-service.ts";
import { getAuditEvents, getFailedJobs, getOperationalHealth, recordAudit, reserveUsage, saveUsageLimits, settleUsage } from "./operations.ts";
import { getCurrentRevision, requestRevision } from "./meeting-revisions.ts";
import { reconcileExport } from "./export-reconciliation.ts";
import { retryProcessing } from "./processing-retry.ts";
import { issueChatBridgeCapability, handleChatBridgeEvent } from "./chat-bridge.ts";
import type { RevisionEnv } from "./meeting-revisions.ts";
import { callbackOAuth, csrf, session, startOAuth } from "./auth.ts";
import { calendarSettings, saveCalendarSettings, rsvpSettings, saveRsvpSettings } from "./calendar.ts";
import { cancelCapture, captureCancellationStatus, captureStopConfirmed, controlCapture, capturePolicy, dispatchCaptures, getCaptureSchedule, invalidateSchedules, saveCapturePolicy, scheduleCapture } from "./capture-scheduling.ts";
import type { AuthSession, Provider } from "./auth.ts";
import { approveAction, exportStatuses, linearOptions } from "./linear.ts";
import { exportNotes, noteExportStatuses } from "./note-exports.ts";
import { testMcp } from "./mcp.ts";
import { artifacts, getMeeting, listMeetings, syncCalendar, syncOptedInCalendars, upcomingMeetings } from "./meetings.ts";
import { authorizeMembership, SUMMARY_MODEL } from "./security.ts";
import type { Operation } from "./security.ts";
import { meetingSettings, saveMeetingSettings, saveSettings, settings } from "./settings.ts";
import { appOrigin, hash, HttpError, json, requestJson, secureCookie } from "./runtime.ts";
import type { Env } from "./runtime.ts";
import { acceptInvitation, createWorkspace, inviteMember, listMembers, listWorkspaces, removeMember, revokeInvitation, switchWorkspace, transferOwnership } from "./workspaces.ts";
function revisions(env: Env): RevisionEnv {
  if (!env.AI || !env.ARTIFACTS.put) throw new HttpError(503, "Note revisions are not configured");
  return { JOBS: env.JOBS, AI: env.AI, ARTIFACTS: {
    get: key => env.ARTIFACTS.get(key),
    put: (key, body, options) => env.ARTIFACTS.put!(key, body, options),
  } };
}
function governance(env: Env): GovernanceEnv {
  return {
    JOBS: env.JOBS,
    ARTIFACTS: {
      async list(options) { if (!env.ARTIFACTS.list) throw new HttpError(503, "Artifact cleanup is not configured"); return env.ARTIFACTS.list(options); },
      async delete(keys) { if (!env.ARTIFACTS.delete) throw new HttpError(503, "Artifact cleanup is not configured"); await env.ARTIFACTS.delete(keys); },
    },
    stopCapture: (organizationId, meetingId) => captureStopConfirmed(env, organizationId, meetingId),
  };
}
function requireAuth(auth: AuthSession | null, operation: Operation): AuthSession {
  if (!auth) throw new HttpError(401, "Sign in to continue");
  if (!authorizeMembership(auth, auth.organizationId, operation)) throw new HttpError(403, "Organization permission required");
  return auth;
}
async function connections(env: Env, org: string) {
  const rows = (await env.JOBS.prepare("SELECT provider, mcp_enabled, mcp_status FROM oauth_connections WHERE organization_id = ?").bind(org).all<{ provider: string; mcp_enabled: number; mcp_status: string }>()).results;
  const linear = rows.find(row => row.provider === "linear");
  return { google: { connected: rows.some(row => row.provider === "google") }, drive: { connected: rows.some(row => row.provider === "google_drive") }, slack: { connected: rows.some(row => row.provider === "slack") }, linear: { connected: !!linear, mcpEnabled: !!linear?.mcp_enabled, mcpStatus: linear?.mcp_status ?? "untested" } };
}
async function route(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  if (url.origin !== appOrigin(env)) throw new HttpError(400, "Invalid application origin");
  if (request.method === "GET" && path === "/health") return json({ status: "ok", service: "product-app" });
  if (!path.startsWith("/api/") && !path.startsWith("/auth/")) {
    if (env.ASSETS) return env.ASSETS.fetch(request);
    return json({ error: "Not found" }, 404);
  }
  const auth = await session(request, env);
  if (request.method === "GET" && path === "/api/session") return json(auth ? { user: { id: auth.userId, email: auth.email }, organization: { id: auth.organizationId, name: auth.organizationName, role: auth.role }, csrfToken: auth.csrfToken } : { user: null });
  const bridgeEvent = path === "/api/chat-bridge/events" && request.method === "POST";
  if (bridgeEvent) {
    const capability = request.headers.get("Authorization")?.match(/^Bearer ([^\s]+)$/)?.[1];
    if (!capability) throw new HttpError(401, "Bridge capability required");
    return json(await handleChatBridgeEvent(env, capability, await requestJson(request) as unknown as Parameters<typeof handleChatBridgeEvent>[2]));
  }
  const oauth = /^\/auth\/(google|linear|google_drive|slack)\/(start|callback)$/.exec(path);
  if (request.method === "GET" && oauth) {
    const provider = oauth[1] as Provider;
    return oauth[2] === "start" ? startOAuth(request, env, auth, provider) : callbackOAuth(request, env, auth, provider);
  }
  const principal = requireAuth(auth, "read");
  if (!["GET", "HEAD", "OPTIONS"].includes(request.method)) csrf(request, env, principal);
  const org = principal.organizationId;
  if (request.method === "GET" && path === "/api/meetings") {
    const limit = url.searchParams.get("limit");
    return json(await listMeetingPage(env, principal, {
      query: url.searchParams.get("q") ?? undefined,
      cursor: url.searchParams.get("cursor") ?? undefined,
      status: url.searchParams.get("status") ?? undefined,
      ...(limit !== null ? { limit: Number(limit) } : {}),
    }));
  }
  if (request.method === "POST" && path === "/api/exports/reconcile") {
    requireAuth(principal, "configure");
    return json(await reconcileExport(env, principal, await requestJson(request) as unknown as Parameters<typeof reconcileExport>[2]));
  }
  if (request.method === "GET" && path === "/api/operations") return json(await getOperationalHealth(env, principal));
  if (request.method === "GET" && path === "/api/operations/failures") return json(await getFailedJobs(env, principal));
  if (request.method === "GET" && path === "/api/operations/audit") return json(await getAuditEvents(env, principal));
  if (request.method === "PUT" && path === "/api/operations/limits") {
    requireAuth(principal, "configure");
    const limits = await saveUsageLimits(env, principal, await requestJson(request) as unknown as Parameters<typeof saveUsageLimits>[2]);
    await recordAudit(env, principal, { action: "usage_limits_changed" });
    return json(limits);
  }
  if (request.method === "POST" && path === "/api/assistant/tools/approve") {
    requireAuth(principal, "configure");
    if (!env.AI) throw new HttpError(503, "Assistant inference is not configured");
    const result = await approveWorkspaceTools({ ...env, AI: env.AI }, principal, await requestJson(request) as unknown as Parameters<typeof approveWorkspaceTools>[2]);
    await recordAudit(env, principal, { action: "tool_approved" });
    return json(result);
  }
  const assistantEvent = path.match(/^\/api\/meetings\/([^/]+)\/assistant$/);
  if (request.method === "POST" && assistantEvent) {
    if (!env.AI) throw new HttpError(503, "Assistant inference is not configured");
    const body = await requestJson(request) as unknown as Parameters<typeof runAssistantEvent>[3];
    if (typeof body.eventId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(body.eventId)) throw new HttpError(400, "Invalid assistant event");
    const operationId = `assistant_${await hash(`${assistantEvent[1]}:${body.runId}:${body.eventId}`)}`;
    let charged = false;
    const result = await runAssistantEvent({ ...env, AI: env.AI, reserveAssistantUsage: async () => {
      await reserveUsage(env, principal, { operationId, kind: "assistant_requests", units: 1 });
      charged = true;
    } }, principal, assistantEvent[1], body);
    if (charged) await settleUsage(env, principal, operationId, { outcome: result.status === "replied" ? "succeeded" : "unknown" });
    return json(result);
  }
  if (request.method === "GET" && path === "/api/retention") return json(await getRetentionPolicy(governance(env), principal));
  if (request.method === "PUT" && path === "/api/retention") {
    requireAuth(principal, "configure");
    return json(await saveRetentionPolicy(governance(env), principal, await requestJson(request)));
  }
  const deletionStatus = path.match(/^\/api\/deletions\/([A-Za-z0-9][A-Za-z0-9_-]{0,127})$/);
  if (request.method === "GET" && deletionStatus) {
    requireAuth(principal, "configure");
    const row = await env.JOBS.prepare("SELECT status, last_error FROM delete_jobs WHERE organization_id = ? AND meeting_id = ?").bind(org, deletionStatus[1]).first<{ status: string; last_error: string | null }>();
    if (!row) throw new HttpError(404, "Deletion request not found");
    return json({ status: row.status, stopPending: row.status === "stop_pending", lastError: row.last_error });
  }
  const download = path.match(/^\/api\/meetings\/([^/]+)\/download\/(markdown|json|vtt|srt)$/);
  if (request.method === "GET" && download) {
    const result = await exportMeetingNotes(env, principal, download[1], download[2] as "markdown" | "json" | "vtt" | "srt");
    if (!/^[A-Za-z0-9_.-]+$/.test(result.filename)) throw new HttpError(500, "Invalid export filename");
    return new Response(result.body, { headers: { "Content-Type": result.contentType, "Content-Disposition": `attachment; filename="${result.filename}"`, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
  }
  const processingRetry = path.match(/^\/api\/meetings\/([^/]+)\/processing\/retry$/);
  if (request.method === "POST" && processingRetry) {
    requireAuth(principal, "configure");
    const result = await retryProcessing(env, org, processingRetry[1]);
    await recordAudit(env, principal, { action: "processing_retried", meetingId: processingRetry[1] });
    return json(result);
  }
  const deletion = path.match(/^\/api\/meetings\/([^/]+)$/);
  if (request.method === "DELETE" && deletion) {
    requireAuth(principal, "configure");
    const result = await requestMeetingDeletion(governance(env), principal, deletion[1]);
    await recordAudit(env, principal, { action: "meeting_deleted", meetingId: deletion[1] });
    return json(result, 202);
  }
  if (request.method === "GET" && path === "/api/capture/policy") return json({ policy: await capturePolicy(env, org) });
  if (request.method === "PUT" && path === "/api/capture/policy") {
    requireAuth(principal, "configure");
    return json({ policy: await saveCapturePolicy(env, org, await requestJson(request)) });
  }
  const control = /^\/api\/meetings\/([^/]+)\/capture\/(status|screenshot|activate|operator-action|finish)$/.exec(path);
  if (control && request.method === (["status", "screenshot"].includes(control[2]) ? "GET" : "POST")) {
    requireAuth(principal, "configure");
    const meeting = await getMeeting(env, org, control[1]);
    return controlCapture(env, org, meeting.id, control[2] as "status" | "screenshot" | "activate" | "operator-action" | "finish", ["activate", "operator-action"].includes(control[2]) ? await requestJson(request) : undefined);
  }
  const bridgeCapability = path.match(/^\/api\/meetings\/([^/]+)\/chat-bridge\/capability$/);
  if (request.method === "POST" && bridgeCapability) {
    requireAuth(principal, "configure");
    const body = await requestJson(request);
    const result = await issueChatBridgeCapability(env, principal, { ...body, organizationId: org, meetingId: bridgeCapability[1] } as unknown as Parameters<typeof issueChatBridgeCapability>[2]);
    await recordAudit(env, principal, { action: "settings_changed", meetingId: bridgeCapability[1] });
    return json(result);
  }
  const capture = path.match(/^\/api\/meetings\/([^/]+)\/capture\/(schedule|cancel)$/);
  if (request.method === "POST" && capture) {
    requireAuth(principal, "configure");
    const meeting = await getMeeting(env, org, capture[1]);
    if (capture[2] === "schedule") {
      const schedule = await scheduleCapture(env, org, meeting.id, undefined, { userId: principal.userId });
      await recordAudit(env, principal, { action: "capture_scheduled", meetingId: meeting.id });
      return json({ schedule });
    }
    const cancelled = await cancelCapture(env, org, meeting.id, { userId: principal.userId });
    await recordAudit(env, principal, { action: "capture_cancelled", meetingId: meeting.id });
    return json({ cancelled, ...await captureCancellationStatus(env, org, meeting.id) });
  }
  if (request.method === "GET" && path === "/api/workspaces") return json(await listWorkspaces(env, principal));
  if (request.method === "POST" && path === "/api/workspaces") return json(await createWorkspace(env, principal, (await requestJson(request)).name), 201);
  if (request.method === "POST" && path === "/api/invitations/accept") return json(await acceptInvitation(env, principal, (await requestJson(request)).token));
  const workspace = /^\/api\/workspaces\/([^/]+)\/(switch|members|invitations|transfer)$/.exec(path);
  if (workspace) {
    const id = workspace[1];
    if (request.method === "POST" && workspace[2] === "switch") return json(await switchWorkspace(env, principal, id));
    if (request.method === "GET" && workspace[2] === "members") return json(await listMembers(env, principal, id));
    if (request.method === "POST" && workspace[2] === "invitations") return json(await inviteMember(env, principal, id, await requestJson(request)), 201);
    if (request.method === "POST" && workspace[2] === "transfer") return json(await transferOwnership(env, principal, id, (await requestJson(request)).userId));
  }
  const remove = /^\/api\/workspaces\/([^/]+)\/(members|invitations)\/([^/]+)$/.exec(path);
  if (request.method === "DELETE" && remove) return json(remove[2] === "members" ? await removeMember(env, principal, remove[1], remove[3]) : await revokeInvitation(env, principal, remove[1], remove[3]));
  if (request.method === "GET" && path === "/api/overview") {
    const linked = await connections(env, org);
    const configuration = await settings(env, org);
    return json({ meetings: await listMeetings(env, org), connections: linked, settings: { ...configuration, linear: { ...configuration.linear, mcpEnabled: linked.linear.mcpEnabled } }, models: [{ id: SUMMARY_MODEL, label: "Llama 3.3 70B (Workers AI)" }] });
  }
  if (request.method === "POST" && path === "/api/logout") {
    await env.JOBS.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(principal.tokenHash).run();
    return new Response(null, { status: 204, headers: { "Set-Cookie": secureCookie("__Host-session", "", 0), "Cache-Control": "no-store" } });
  }
  if (request.method === "POST" && path === "/api/settings") {
    requireAuth(principal, "configure");
    await saveSettings(env, org, await requestJson(request));
    await recordAudit(env, principal, { action: "settings_changed" });
    return json({ saved: true });
  }
  if (request.method === "GET" && path === "/api/calendar/rsvp") return json(await rsvpSettings(env, org));
  if (request.method === "PUT" && path === "/api/calendar/rsvp") {
    if (principal.role !== "owner") throw new HttpError(403, "Workspace owner permission required");
    return json(await saveRsvpSettings(env, org, principal.userId, await requestJson(request)));
  }
  if (request.method === "GET" && path === "/api/calendar/upcoming") {
    const configuration = await calendarSettings(env, org);
    return json({ meetings: await upcomingMeetings(env, org, configuration.lookaheadDays), ...configuration });
  }
  if (request.method === "POST" && path === "/api/calendar/settings") {
    requireAuth(principal, "configure");
    await saveCalendarSettings(env, org, await requestJson(request));
    return json({ saved: true });
  }
  if (request.method === "POST" && path === "/api/calendar/sync") {
    requireAuth(principal, "configure");
    const result = await syncCalendar(env, org);
    await invalidateSchedules(env, org);
    return json(result);
  }
  const disconnect = /^\/api\/connections\/(google|linear|google_drive|slack)\/disconnect$/.exec(path);
  if (request.method === "POST" && disconnect) {
    requireAuth(principal, "configure");
    await env.JOBS.prepare("DELETE FROM oauth_connections WHERE organization_id = ? AND provider = ?").bind(org, disconnect[1]).run();
    if (disconnect[1] === "google") await invalidateSchedules(env, org);
    return json({ disconnected: true });
  }
  if (request.method === "GET" && path === "/api/linear/options") {
    requireAuth(principal, "configure");
    const team = url.searchParams.get("teamId") ?? (await settings(env, org)).linear.teamId;
    if (team && !/^[0-9a-f-]{36}$/i.test(team)) throw new HttpError(400, "Invalid Linear team");
    return json(await linearOptions(env, org, team));
  }
  if (request.method === "POST" && path === "/api/linear/mcp/test") {
    requireAuth(principal, "configure");
    return json(await testMcp(env, org));
  }
  const revisionRoute = path.match(/^\/api\/meetings\/([^/]+)\/revisions$/);
  if (revisionRoute && request.method === "GET") return json(await getCurrentRevision({ JOBS: env.JOBS, ARTIFACTS: { get: key => env.ARTIFACTS.get(key) } }, principal, revisionRoute[1]));
  if (revisionRoute && request.method === "POST") {
    requireAuth(principal, "configure");
    const body = await requestJson(request, 2 * 1024 * 1024) as unknown as Parameters<typeof requestRevision>[3];
    const result = await requestRevision(revisions(env), principal, revisionRoute[1], body);
    await recordAudit(env, principal, { action: "notes_revised", meetingId: revisionRoute[1] });
    return json(result);
  }
  const audio = path.match(/^\/api\/meetings\/([^/]+)\/audio$/);
  if (audio) {
    return serveMeetingAudio({ JOBS: env.JOBS, ARTIFACTS: {
      async get(key, options) {
        const stored = await env.ARTIFACTS.get(key, options);
        if (!stored) return null;
        if (!stored.body) throw new HttpError(503, "Audio streaming is not configured");
        return { ...stored, body: stored.body, arrayBuffer: () => stored.arrayBuffer() };
      },
    } }, principal, audio[1], request);
  }
  const detail = path.match(/^\/api\/meetings\/([^/]+)$/);
  if (request.method === "GET" && detail) {
    const meeting = await getMeeting(env, org, detail[1]);
    const captureSchedule = await getCaptureSchedule(env, org, meeting.id);
    const cancellation = captureSchedule ? await captureCancellationStatus(env, org, meeting.id) : null;
    const meetingSettingsData = await meetingSettings(env, org, meeting.id);
    const revised = await getCurrentRevision({ JOBS: env.JOBS, ARTIFACTS: { get: key => env.ARTIFACTS.get(key) } }, principal, meeting.id);
    const artifactData = revised ? { transcript: revised.transcript, summary: revised.summary } : await artifacts(env, org, meeting);
    const exports = await exportStatuses(env, org, meeting.id, meeting.generation, revised?.revision ?? 0, principal.role === "owner" || principal.role === "admin");
    const noteExports = await noteExportStatuses(env, org, meeting.id, meeting.generation, revised?.revision ?? 0, principal.role === "owner" || principal.role === "admin");
    const failure = await env.JOBS.prepare(`SELECT f.code, f.attempts, f.recorded_at FROM processing_failures f
      JOIN meeting_jobs j ON j.organization_id = f.organization_id AND j.meeting_id = f.meeting_id AND j.generation = f.generation
      JOIN meeting_heads h ON h.organization_id = j.organization_id AND h.meeting_id = j.meeting_id AND h.generation = j.generation
      WHERE f.organization_id = ? AND f.meeting_id = ? AND f.generation = ? AND j.tombstoned = 0 AND h.tombstoned = 0
        AND j.state IN ('pending', 'transcribed')
        AND NOT EXISTS (SELECT 1 FROM deleted_meetings d WHERE d.organization_id = j.organization_id AND d.meeting_id = j.meeting_id)`)
      .bind(org, meeting.id, meeting.generation).first<{ code: string; attempts: number; recorded_at: number }>();
    const processingFailure = failure ? { code: failure.code, attempts: failure.attempts, recordedAt: failure.recorded_at } : null;
    // Final authorization check immediately before synchronous response construction, so a
    // mid-read revocation or deletion cannot leak private content through buffered artifacts.
    const live = await env.JOBS.prepare(`SELECT 1 FROM memberships m WHERE m.organization_id = ? AND m.user_id = ?
      AND NOT EXISTS (SELECT 1 FROM deleted_meetings d WHERE d.organization_id = ? AND d.meeting_id = ?)
      AND NOT EXISTS (SELECT 1 FROM meeting_heads h WHERE h.organization_id = ? AND h.meeting_id = ? AND (h.tombstoned = 1 OR h.generation != ?))
      AND COALESCE((SELECT revision FROM meeting_revision_heads WHERE organization_id = ? AND meeting_id = ? AND generation = ?), 0) = ?`)
      .bind(org, principal.userId, org, meeting.id, org, meeting.id, meeting.generation, org, meeting.id, meeting.generation, revised?.revision ?? 0).first();
    if (!live) return json({ error: "Not found" }, 404);
    return json({ revision: revised?.revision ?? 0, meeting, captureSchedule: captureSchedule ? { ...captureSchedule, ...cancellation } : null, ...meetingSettingsData, ...artifactData, exports, noteExports, processingFailure });
  }
  const override = /^\/api\/meetings\/([^/]+)\/settings$/.exec(path);
  if (request.method === "PUT" && override) {
    requireAuth(principal, "configure");
    const meeting = await getMeeting(env, org, override[1]);
    await saveMeetingSettings(env, org, meeting.id, await requestJson(request));
    return json(await meetingSettings(env, org, meeting.id));
  }
  const notesExport = /^\/api\/meetings\/([^/]+)\/export\/(google-doc|slack)$/.exec(path);
  if (request.method === "POST" && notesExport) {
    requireAuth(principal, "approve");
    const body = await requestJson(request);
    if (Object.keys(body).some(key => !["generation", "revision", "retryFailed"].includes(key)) || body.retryFailed !== undefined && typeof body.retryFailed !== "boolean") throw new HttpError(400, "Provide the viewed generation, optional revision and retryFailed boolean");
    if (body.retryFailed === true) requireAuth(principal, "configure");
    return json(await exportNotes(env, principal, notesExport[1], body.generation as number, notesExport[2] as "google-doc" | "slack", body.retryFailed === true, body.revision === undefined ? 0 : body.revision as number));
  }
  const approve = /^\/api\/meetings\/([^/]+)\/actions\/(\d+)\/approve$/.exec(path);
  if (request.method === "POST" && approve) {
    requireAuth(principal, "approve");
    const body = await requestJson(request);
    if (Object.keys(body).some(key => !["generation", "revision", "retryFailed"].includes(key)) || body.retryFailed !== undefined && typeof body.retryFailed !== "boolean") throw new HttpError(400, "Provide the viewed generation and optional retryFailed boolean");
    if (body.retryFailed === true) requireAuth(principal, "configure");
    return json(await approveAction(env, org, approve[1], Number(approve[2]), body.generation as number, body.retryFailed === true, principal.userId, body.revision === undefined ? 0 : body.revision as number));
  }
  return json({ error: "Not found" }, 404);
}
export default {
  async scheduled(_event: unknown, env: Env): Promise<void> {
    let failed = false;
    for (const operation of [
      () => syncConnectedCalendars(env),
      () => syncOptedInCalendars(env),
      () => dispatchCaptures(env),
      () => sweepRetention(governance(env)),
      () => sweepOrphanAttempts(governance(env)),
      () => sweepMeetingDeletions(governance(env)),
    ]) {
      try { await operation(); } catch { failed = true; }
    }
    if (failed) throw new Error("Scheduled maintenance incomplete");
  },
  async fetch(request: Request, env: Env): Promise<Response> {
    try { return await route(request, env); }
    catch (error) {
      if (error instanceof HttpError) return json({ error: error.message }, error.status);
      return json({ error: "Request could not be completed. Check configuration or try again." }, 500);
    }
  },
};
