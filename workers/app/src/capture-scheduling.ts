import { captureEligibility, captureScheduleKey } from "./capture-policy.ts";
import type { CapturePolicy } from "./capture-policy.ts";
import { HttpError } from "./runtime.ts";
import type { Env } from "./runtime.ts";
import { meetingSettings } from "./settings.ts";
import { reserveUsage, settleUsage } from "./operations.ts";
import { SCHEDULE_AUTHORIZATION } from "../../pipeline/src/ingestion-scheduling.ts";

interface EventRow { id: string; start_time: string; end_time: string; meet_url: string | null; status: string; attendees_json: string; connection_version: string | null; capture_revision: number }
interface ScheduleRow { id: string; organization_id: string; meeting_id: string; revision: number; status: string; run_id: string | null; generation: number; due_at: number; event_start: string; meet_url: string }
function schedule(row: ScheduleRow) {
  return { id: row.id, meetingId: row.meeting_id, revision: row.revision, status: row.status, runId: row.run_id, generation: row.generation, dueAt: row.due_at, eventStart: row.event_start, meetUrl: row.meet_url };
}
export async function capturePolicy(env: Env, org: string): Promise<CapturePolicy> {
  const row = await env.JOBS.prepare("SELECT enabled, bot_email, consent_acknowledged FROM capture_policies WHERE organization_id = ?").bind(org).first<{ enabled: number; bot_email: string; consent_acknowledged: number }>();
  return row ? { enabled: row.enabled === 1, botEmail: row.bot_email, consentAcknowledged: row.consent_acknowledged === 1 } : { enabled: false, botEmail: "", consentAcknowledged: false };
}
export async function saveCapturePolicy(env: Env, org: string, body: Record<string, unknown>): Promise<CapturePolicy> {
  if (Object.keys(body).length !== 3 || typeof body.enabled !== "boolean" || typeof body.consentAcknowledged !== "boolean" || typeof body.botEmail !== "string" || body.botEmail.length > 254 || (body.botEmail !== "" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.botEmail))) throw new HttpError(400, "Provide enabled, botEmail and consentAcknowledged");
  if (body.enabled && (!body.botEmail || !body.consentAcknowledged)) throw new HttpError(400, "Capture requires a bot email and acknowledged consent");
  await env.JOBS.prepare(`INSERT INTO capture_policies (organization_id, enabled, bot_email, consent_acknowledged) VALUES (?, ?, ?, ?)
    ON CONFLICT(organization_id) DO UPDATE SET enabled = excluded.enabled, bot_email = excluded.bot_email,
    consent_acknowledged = excluded.consent_acknowledged, revision = capture_policies.revision + 1`)
    .bind(org, Number(body.enabled), body.botEmail.toLowerCase(), Number(body.consentAcknowledged)).run();
  await invalidateSchedules(env, org);
  return capturePolicy(env, org);
}
export async function getCaptureSchedule(env: Env, org: string, meetingId: string) {
  const row = await env.JOBS.prepare("SELECT * FROM capture_schedules WHERE organization_id = ? AND meeting_id = ? ORDER BY revision DESC LIMIT 1").bind(org, meetingId).first<ScheduleRow>();
  return row ? schedule(row) : null;
}
async function captureUsageId(org: string, meetingId: string, revision: number): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(captureScheduleKey(org, meetingId, revision)));
  return `capture_${Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("")}`;
}

export async function scheduleCapture(env: Env, org: string, meetingId: string, now = Date.now(), actor?: { userId: string }) {
  const assistant = (await meetingSettings(env, org, meetingId)).effectiveSettings.assistant;
  if (!assistant.notesEnabled && !assistant.liveEnabled) throw new HttpError(409, "Enable notes or the live assistant before scheduling");
  const event = await env.JOBS.prepare(`SELECT * FROM calendar_events WHERE organization_id = ? AND id = ?
    AND NOT EXISTS (SELECT 1 FROM deleted_meetings d WHERE d.organization_id = calendar_events.organization_id AND d.meeting_id = calendar_events.id)`)
    .bind(org, meetingId).first<EventRow>();
  if (!event) throw new HttpError(404, "Calendar meeting not found");
  const policy = await capturePolicy(env, org);
  const attendees = JSON.parse(event.attendees_json) as Array<{ email: string; responseStatus?: string }>;
  const eligibility = captureEligibility({ id: event.id, startTime: event.start_time, endTime: event.end_time, meetUrl: event.meet_url, status: event.status, botInvited: attendees.some(a => a.email.toLowerCase() === policy.botEmail && a.responseStatus !== "declined") }, policy, now);
  if (!eligibility.eligible) throw new HttpError(409, eligibility.reason!);
  const connection = await env.JOBS.prepare("SELECT version FROM oauth_connections WHERE organization_id = ? AND provider = 'google'").bind(org).first<{ version: string }>();
  if (!connection || connection.version !== event.connection_version) throw new HttpError(409, "Sync the current Google connection before scheduling");
  if (await env.JOBS.prepare("SELECT 1 FROM meeting_heads WHERE organization_id = ? AND meeting_id = ?").bind(org, meetingId).first()) throw new HttpError(409, "This meeting already has a recording");
  const units = Math.max(1, Math.min(10800, Math.ceil((Date.parse(event.end_time) - Date.parse(event.start_time)) / 1000)));
  const reserve = async (revision: number) => {
    if (actor) await reserveUsage(env, { organizationId: org, userId: actor.userId }, { operationId: await captureUsageId(org, meetingId, revision), kind: "capture_seconds", units });
  };
  const existing = await getCaptureSchedule(env, org, meetingId);
  if (existing && ["queued", "dispatched", "awaiting_admission", "unknown"].includes(existing.status)) {
    await reserve(existing.revision);
    return existing;
  }
  const changed = await env.JOBS.prepare(`UPDATE calendar_events SET capture_enabled = 1, capture_revision = capture_revision + 1
    WHERE organization_id = ? AND id = ? AND capture_revision = ?
    AND NOT EXISTS (SELECT 1 FROM deleted_meetings d WHERE d.organization_id = calendar_events.organization_id AND d.meeting_id = calendar_events.id)
    AND NOT EXISTS (SELECT 1 FROM meeting_heads h WHERE h.organization_id = calendar_events.organization_id AND h.meeting_id = calendar_events.id)
    RETURNING capture_revision`).bind(org, meetingId, event.capture_revision).first<{ capture_revision: number }>();
  if (!changed) throw new HttpError(409, "Calendar event changed; retry scheduling");
  const revision = changed.capture_revision;
  const id = captureScheduleKey(org, meetingId, revision);
  await reserve(revision);
  await env.JOBS.prepare(`INSERT INTO capture_schedules (id, organization_id, meeting_id, revision, policy_revision, connection_version, event_start, meet_url, due_at, status, generation, created_at)
    SELECT ?, ?, ?, ?, p.revision, ?, ?, ?, ?, 'queued',
      coalesce((SELECT max(generation) FROM capture_run_bindings WHERE organization_id = ? AND meeting_id = ?), 0) + 1, ?
    FROM capture_policies p JOIN calendar_events e ON e.organization_id = p.organization_id
    JOIN oauth_connections c ON c.organization_id = p.organization_id AND c.provider = 'google'
    WHERE p.organization_id = ? AND e.id = ? AND e.capture_revision = ? AND e.capture_enabled = 1
    AND p.enabled = 1 AND p.consent_acknowledged = 1 AND c.version = ? AND e.connection_version = c.version
    AND e.start_time = ? AND e.meet_url = ?
    AND NOT EXISTS (SELECT 1 FROM deleted_meetings d WHERE d.organization_id = e.organization_id AND d.meeting_id = e.id)
    AND NOT EXISTS (SELECT 1 FROM meeting_heads h WHERE h.organization_id = e.organization_id AND h.meeting_id = e.id)`)
    .bind(id, org, meetingId, revision, connection.version, event.start_time, event.meet_url, Math.max(now, Date.parse(event.start_time)), org, meetingId, now, org, meetingId, revision, connection.version, event.start_time, event.meet_url).run();
  const result = await getCaptureSchedule(env, org, meetingId);
  if (!result || result.id !== id) throw new HttpError(409, "Capture configuration changed; retry scheduling");
  return result;
}
async function runner(env: Env, action: "start" | "stop" | "status" | "screenshot" | "activate" | "operator-action" | "finish", body: Record<string, unknown>): Promise<Response> {
  if (!env.CAPTURE_RUNNER || !env.SCHEDULER_TOKEN || new TextEncoder().encode(env.SCHEDULER_TOKEN).length < 32) throw new Error("Capture runner is not configured");
  return env.CAPTURE_RUNNER.fetch(new Request(`https://capture.internal/internal/schedules/${action}`, { method: "POST", headers: { Authorization: `Bearer ${env.SCHEDULER_TOKEN}`, "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(60_000) }));
}
async function stopInvalidated(env: Env, org?: string): Promise<void> {
  const rows = await env.JOBS.prepare(`SELECT * FROM capture_schedules WHERE status IN ('cancelled', 'invalidated', 'failed') AND run_id IS NOT NULL AND dispatched_at IS NOT NULL${org ? " AND organization_id = ?" : ""} LIMIT 20`).bind(...(org ? [org] : [])).all<ScheduleRow>();
  for (const row of rows.results) {
    try {
      const response = await runner(env, "stop", { runId: row.run_id });
      if (response.ok) await env.JOBS.prepare("UPDATE capture_schedules SET dispatched_at = NULL WHERE id = ? AND status IN ('cancelled', 'invalidated', 'failed')").bind(row.id).run();
    } catch { /* Keep the stop pending for the next cron without renewing capture authority. */ }
  }
}
export async function controlCapture(env: Env, org: string, meetingId: string, action: "status" | "screenshot" | "activate" | "operator-action" | "finish", input?: Record<string, unknown>): Promise<Response> {
  const current = await getCaptureSchedule(env, org, meetingId);
  if (!current?.runId || !["dispatched", "awaiting_admission", "unknown"].includes(current.status)) throw new HttpError(409, "No active scheduled capture");
  if (action === "activate" || action === "operator-action") {
    const valid = await env.JOBS.prepare(`SELECT 1 FROM capture_schedules s JOIN calendar_events e ON e.organization_id = s.organization_id AND e.id = s.meeting_id
      JOIN capture_policies p ON p.organization_id = s.organization_id JOIN oauth_connections c ON c.organization_id = s.organization_id AND c.provider = 'google'
      WHERE s.id = ? AND s.status IN ('dispatched', 'awaiting_admission') AND ${SCHEDULE_AUTHORIZATION}
      AND julianday(e.end_time) > julianday('now')`).bind(current.id).first();
    if (!valid) throw new HttpError(409, "Capture authorization changed");
    if (action === "activate") {
      if (!input || Object.keys(input).length !== 2 || input.admitted_by_operator !== true || input.recording_permission_confirmed !== true) throw new HttpError(400, "Explicit admission and recording permission confirmations are required");
    } else if (!input || !((input.action === "click" && Object.keys(input).length === 3 && typeof input.x === "number" && Number.isFinite(input.x) && input.x >= 0 && input.x <= 1280 && typeof input.y === "number" && Number.isFinite(input.y) && input.y >= 0 && input.y <= 900) || (input.action === "type" && Object.keys(input).length === 2 && input.text === "Transcription bot (recording with permission)"))) throw new HttpError(400, "Invalid operator action");
  }
  return runner(env, action, { runId: current.runId, ...(["activate", "operator-action"].includes(action) ? { input } : {}) });
}
export async function captureStopConfirmed(env: Env, org: string, meetingId: string): Promise<boolean> {
  await cancelCapture(env, org, meetingId);
  const pending = await env.JOBS.prepare(`SELECT 1 FROM capture_schedules WHERE organization_id = ? AND meeting_id = ?
    AND run_id IS NOT NULL AND dispatched_at IS NOT NULL LIMIT 1`).bind(org, meetingId).first();
  return pending === null;
}

export async function captureCancellationStatus(env: Env, org: string, meetingId: string): Promise<{ stopConfirmed: boolean; stopPending: boolean }> {
  const pending = await env.JOBS.prepare(`SELECT 1 FROM capture_schedules WHERE organization_id = ? AND meeting_id = ?
    AND status IN ('cancelled', 'invalidated', 'failed') AND run_id IS NOT NULL AND dispatched_at IS NOT NULL LIMIT 1`).bind(org, meetingId).first();
  return { stopConfirmed: pending === null, stopPending: pending !== null };
}

export async function cancelCapture(env: Env, org: string, meetingId: string, actor?: { userId: string }): Promise<boolean> {
  await env.JOBS.prepare("UPDATE calendar_events SET capture_enabled = 0, capture_revision = capture_revision + 1 WHERE organization_id = ? AND id = ?").bind(org, meetingId).run();
  const result = await env.JOBS.prepare("UPDATE capture_schedules SET status = 'cancelled' WHERE organization_id = ? AND meeting_id = ? AND status IN ('queued', 'dispatched', 'awaiting_admission', 'unknown') RETURNING *").bind(org, meetingId).all<ScheduleRow>();
  for (const row of result.results) {
    // A run ID survives confirmed stops; dispatched usage has no duration reconciliation yet.
    if (actor && row.run_id === null) await settleUsage(env, { organizationId: org, userId: actor.userId }, await captureUsageId(org, meetingId, row.revision), { outcome: "released" });
  }
  await stopInvalidated(env, org);
  return result.results.length > 0;
}
export async function invalidateSchedules(env: Env, org?: string): Promise<void> {
  await env.JOBS.prepare(`UPDATE capture_schedules AS s SET status = 'invalidated'
    WHERE s.status IN ('queued', 'dispatched', 'awaiting_admission', 'unknown') ${org ? "AND s.organization_id = ?" : ""}
    AND NOT EXISTS (SELECT 1 FROM calendar_events e JOIN capture_policies p ON p.organization_id = e.organization_id
      JOIN oauth_connections c ON c.organization_id = e.organization_id AND c.provider = 'google'
      WHERE ${SCHEDULE_AUTHORIZATION} AND julianday(e.end_time, '+15 minutes') > julianday('now'))`).bind(...(org ? [org] : [])).run();
  await stopInvalidated(env, org);
}
export async function dispatchCaptures(env: Env, now = Date.now()): Promise<void> {
  await env.JOBS.prepare(`UPDATE capture_schedules SET status = 'completed', dispatched_at = NULL
    WHERE status IN ('dispatched', 'awaiting_admission', 'unknown') AND EXISTS
    (SELECT 1 FROM capture_attempts a WHERE a.run_id = capture_schedules.run_id AND a.accepted = 1)`).run();
  await env.JOBS.prepare(`UPDATE capture_schedules SET status = 'invalidated'
    WHERE status = 'unknown' AND run_id IS NOT NULL AND dispatched_at IS NOT NULL AND dispatched_at <= ?`)
    .bind(now - 120_000).run();
  await invalidateSchedules(env);
  if (!env.CAPTURE_PIPELINE || !env.INGEST_SCHEDULER_TOKEN || env.INGEST_SCHEDULER_TOKEN.length < 32 || !env.CAPTURE_RUNNER || !env.SCHEDULER_TOKEN) return;
  const runId = crypto.randomUUID();
  // A single global pilot slot prevents cron overlap and unbounded container creation.
  const claimed = await env.JOBS.prepare(`UPDATE capture_schedules SET status = 'dispatched', run_id = ?, dispatched_at = ?
    WHERE id = (SELECT s.id FROM capture_schedules s JOIN calendar_events e ON e.organization_id = s.organization_id AND e.id = s.meeting_id
      JOIN capture_policies p ON p.organization_id = s.organization_id JOIN oauth_connections c ON c.organization_id = s.organization_id AND c.provider = 'google'
      WHERE s.status = 'queued' AND s.due_at <= ? AND ${SCHEDULE_AUTHORIZATION}
      AND julianday(e.end_time) > julianday(?) ORDER BY s.due_at LIMIT 1)
    AND status = 'queued' AND NOT EXISTS (SELECT 1 FROM capture_schedules WHERE status IN ('dispatched', 'awaiting_admission', 'unknown') OR (run_id IS NOT NULL AND dispatched_at IS NOT NULL)) RETURNING *`)
    .bind(runId, now, now + 60_000, new Date(now).toISOString()).first<ScheduleRow>();
  if (!claimed) return;
  try {
    const modes = (await meetingSettings(env, claimed.organization_id, claimed.meeting_id)).effectiveSettings.assistant;
    if (!modes.notesEnabled && !modes.liveEnabled) {
      await env.JOBS.prepare("UPDATE capture_schedules SET status = 'invalidated', dispatched_at = NULL WHERE id = ? AND status = 'dispatched'").bind(claimed.id).run();
      return;
    }
    await env.JOBS.prepare(`INSERT INTO capture_run_bindings (run_id, organization_id, meeting_id, generation, schedule_id)
      SELECT run_id, organization_id, meeting_id, generation, id FROM capture_schedules WHERE id = ? AND status = 'dispatched'`).bind(claimed.id).run();
    // The agent registers its own chunked attempt at upload time; preregistering here would create
    // a legacy-format row that blocks that registration for the same run id. Fail fast here only.
    const valid = await env.JOBS.prepare(`SELECT 1 FROM capture_schedules s JOIN calendar_events e ON e.organization_id = s.organization_id AND e.id = s.meeting_id
      JOIN capture_policies p ON p.organization_id = s.organization_id JOIN oauth_connections c ON c.organization_id = s.organization_id AND c.provider = 'google'
      WHERE s.id = ? AND s.status = 'dispatched' AND ${SCHEDULE_AUTHORIZATION}
      AND julianday(e.end_time) > julianday(?)
      AND NOT EXISTS (SELECT 1 FROM meeting_heads h WHERE h.organization_id = s.organization_id AND h.meeting_id = s.meeting_id)
      AND NOT EXISTS (SELECT 1 FROM meeting_jobs j WHERE j.organization_id = s.organization_id AND j.meeting_id = s.meeting_id)`).bind(claimed.id, new Date(now).toISOString()).first();
    if (!valid) throw new Error("Capture authorization changed");
  } catch {
    await env.JOBS.prepare("UPDATE capture_schedules SET status = 'failed', dispatched_at = NULL WHERE id = ? AND status = 'dispatched'").bind(claimed.id).run();
    return;
  }
  const currentModes = (await meetingSettings(env, claimed.organization_id, claimed.meeting_id)).effectiveSettings.assistant;
  if (!currentModes.notesEnabled && !currentModes.liveEnabled) {
    await env.JOBS.prepare("UPDATE capture_schedules SET status = 'invalidated', dispatched_at = NULL WHERE id = ? AND status = 'dispatched'").bind(claimed.id).run();
    return;
  }
  let status = "unknown";
  try { const response = await runner(env, "start", { runId, meetUrl: claimed.meet_url, config: { notesEnabled: currentModes.notesEnabled, liveEnabled: currentModes.liveEnabled } }); if (response.ok) status = "awaiting_admission"; }
  catch { /* A lost response cannot prove the browser did not start. Never retry start. */ }
  await env.JOBS.prepare("UPDATE capture_schedules SET status = ? WHERE id = ? AND status = 'dispatched'").bind(status, claimed.id).run();
  await invalidateSchedules(env);
}
