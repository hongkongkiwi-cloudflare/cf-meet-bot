import type { AuthSession } from "./auth.ts";
import { HttpError, object } from "./runtime.ts";
import type { Env } from "./runtime.ts";

export type UsageKind = "capture_seconds" | "transcription_seconds" | "summary_requests" | "assistant_requests";
export type UsageLimits = Record<UsageKind, number>;
export interface UsageRequest { operationId: string; kind: UsageKind; units: number }

const DEFAULTS: UsageLimits = { capture_seconds: 360000, transcription_seconds: 360000, summary_requests: 1000, assistant_requests: 1000 };
const KINDS = Object.keys(DEFAULTS) as UsageKind[];
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const ACTIONS = ["capture_scheduled", "capture_cancelled", "meeting_deleted", "settings_changed", "tool_approved", "processing_retried", "notes_revised", "usage_limits_changed"] as const;
export type AuditAction = typeof ACTIONS[number];
const month = () => new Date().toISOString().slice(0, 7);

async function membership(env: Env, auth: AuthSession | Pick<AuthSession, "organizationId" | "userId">, admin = false): Promise<void> {
  const row = await env.JOBS.prepare("SELECT role FROM memberships WHERE organization_id = ? AND user_id = ?")
    .bind(auth.organizationId, auth.userId).first<{ role: string }>();
  if (!row || (admin && row.role !== "owner" && row.role !== "admin")) throw new HttpError(403, "Workspace membership required");
}
async function limitsFor(env: Env, org: string): Promise<UsageLimits> {
  const row = await env.JOBS.prepare("SELECT capture_seconds, transcription_seconds, summary_requests, assistant_requests FROM usage_limits WHERE organization_id = ?")
    .bind(org).first<UsageLimits>();
  return { ...(row ?? DEFAULTS) };
}
async function usedFor(env: Env, org: string, currentMonth: string): Promise<UsageLimits> {
  const rows = await env.JOBS.prepare("SELECT kind, SUM(units) AS units FROM usage_operations WHERE organization_id = ? AND month = ? AND status != 'released' GROUP BY kind")
    .bind(org, currentMonth).all<{ kind: UsageKind; units: number }>();
  const used: UsageLimits = { capture_seconds: 0, transcription_seconds: 0, summary_requests: 0, assistant_requests: 0 };
  for (const row of rows.results) used[row.kind] = row.units;
  return used;
}
export async function reserveUsage(env: Env, auth: AuthSession | Pick<AuthSession, "organizationId" | "userId">, input: UsageRequest): Promise<{ status: "reserved" | "duplicate"; remaining: number }> {
  await membership(env, auth);
  if (!input || typeof input.operationId !== "string" || !ID.test(input.operationId) || !KINDS.includes(input.kind) || !Number.isSafeInteger(input.units) || input.units <= 0) throw new HttpError(400, "Invalid usage request");
  const currentMonth = month();
  const inserted = await env.JOBS.prepare(`INSERT INTO usage_operations (organization_id, operation_id, actor_user_id, month, kind, units, status)
    SELECT ?, ?, ?, ?, ?, ?, 'reserved'
    WHERE EXISTS (SELECT 1 FROM memberships WHERE organization_id = ? AND user_id = ?)
      AND ? + COALESCE((SELECT SUM(units) FROM usage_operations WHERE organization_id = ? AND month = ? AND kind = ? AND status != 'released'), 0)
        <= COALESCE((SELECT CASE ? WHEN 'capture_seconds' THEN capture_seconds WHEN 'transcription_seconds' THEN transcription_seconds
          WHEN 'summary_requests' THEN summary_requests WHEN 'assistant_requests' THEN assistant_requests END FROM usage_limits WHERE organization_id = ?), ?)
    ON CONFLICT (organization_id, operation_id) DO NOTHING RETURNING operation_id`)
    .bind(auth.organizationId, input.operationId, auth.userId, currentMonth, input.kind, input.units, auth.organizationId, auth.userId,
      input.units, auth.organizationId, currentMonth, input.kind, input.kind, auth.organizationId, DEFAULTS[input.kind]).first();
  if (!inserted) {
    await membership(env, auth);
    const existing = await env.JOBS.prepare("SELECT kind, units FROM usage_operations WHERE organization_id = ? AND operation_id = ?")
      .bind(auth.organizationId, input.operationId).first<{ kind: UsageKind; units: number }>();
    if (!existing) throw new HttpError(429, "Usage limit exceeded");
    if (existing.kind !== input.kind || existing.units !== input.units) throw new HttpError(409, "Operation identity conflicts with existing usage");
  }
  const limits = await limitsFor(env, auth.organizationId);
  const used = await usedFor(env, auth.organizationId, currentMonth);
  return { status: inserted ? "reserved" : "duplicate", remaining: Math.max(0, limits[input.kind] - used[input.kind]) };
}
export async function settleUsage(env: Env, auth: AuthSession | Pick<AuthSession, "organizationId" | "userId">, operationId: string, input: { outcome: "succeeded" | "unknown" | "released" }): Promise<void> {
  await membership(env, auth);
  if (typeof operationId !== "string" || !ID.test(operationId) || !input || !["succeeded", "unknown", "released"].includes(input.outcome)) throw new HttpError(400, "Invalid settlement");
  const updated = await env.JOBS.prepare(`UPDATE usage_operations SET status = ? WHERE organization_id = ? AND operation_id = ? AND status = 'reserved'
    AND EXISTS (SELECT 1 FROM memberships m WHERE m.organization_id = usage_operations.organization_id AND m.user_id = ?
      AND (usage_operations.actor_user_id = m.user_id OR m.role IN ('owner', 'admin')))`)
    .bind(input.outcome, auth.organizationId, operationId, auth.userId).run();
  if (updated.meta.changes === 1) return;
  await membership(env, auth);
  const existing = await env.JOBS.prepare(`SELECT u.status, u.actor_user_id, m.role FROM usage_operations u JOIN memberships m ON m.organization_id = u.organization_id AND m.user_id = ?
    WHERE u.organization_id = ? AND u.operation_id = ?`).bind(auth.userId, auth.organizationId, operationId)
    .first<{ status: string; actor_user_id: string; role: string }>();
  if (!existing) throw new HttpError(404, "Operation not found");
  if (existing.actor_user_id !== auth.userId && existing.role !== "owner" && existing.role !== "admin") throw new HttpError(403, "Operation belongs to another member");
  if (existing.status !== input.outcome) throw new HttpError(409, "Operation already settled");
}
export async function saveUsageLimits(env: Env, auth: AuthSession, limits: UsageLimits): Promise<UsageLimits> {
  await membership(env, auth, true);
  const value = object(limits);
  if (Object.keys(value).length !== KINDS.length || KINDS.some(kind => !Object.hasOwn(value, kind) || !Number.isInteger(value[kind]) || (value[kind] as number) < 0 || (value[kind] as number) > 1000000000)) throw new HttpError(400, "Invalid usage limits");
  const result = await env.JOBS.prepare(`INSERT INTO usage_limits (organization_id, capture_seconds, transcription_seconds, summary_requests, assistant_requests)
    SELECT ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM memberships WHERE organization_id = ? AND user_id = ? AND role IN ('owner', 'admin'))
    ON CONFLICT (organization_id) DO UPDATE SET capture_seconds = excluded.capture_seconds, transcription_seconds = excluded.transcription_seconds,
      summary_requests = excluded.summary_requests, assistant_requests = excluded.assistant_requests`)
    .bind(auth.organizationId, limits.capture_seconds, limits.transcription_seconds, limits.summary_requests, limits.assistant_requests, auth.organizationId, auth.userId).run();
  if (result.meta.changes !== 1) throw new HttpError(403, "Workspace admin required");
  return { ...limits };
}
export async function getOperationalHealth(env: Env, auth: AuthSession): Promise<{ limits: UsageLimits; used: UsageLimits; pendingJobs: number; failedJobs: number; pendingDeletions: number }> {
  await membership(env, auth);
  const org = auth.organizationId;
  const counts = await env.JOBS.prepare(`SELECT COUNT(*) AS pendingJobs, COALESCE(SUM(CASE WHEN f.meeting_id IS NOT NULL THEN 1 ELSE 0 END), 0) AS failedJobs
    FROM meeting_heads h JOIN meeting_jobs j ON j.organization_id = h.organization_id AND j.meeting_id = h.meeting_id AND j.generation = h.generation
    LEFT JOIN processing_failures f ON f.organization_id = j.organization_id AND f.meeting_id = j.meeting_id AND f.generation = j.generation
    WHERE h.organization_id = ? AND h.tombstoned = 0 AND j.tombstoned = 0 AND j.state IN ('pending', 'transcribed')
      AND NOT EXISTS (SELECT 1 FROM deleted_meetings d WHERE d.organization_id = h.organization_id AND d.meeting_id = h.meeting_id)`)
    .bind(org).first<{ pendingJobs: number; failedJobs: number }>();
  const deletions = await env.JOBS.prepare("SELECT COUNT(*) AS count FROM delete_jobs WHERE organization_id = ? AND status != 'deleted'")
    .bind(org).first<{ count: number }>();
  return { limits: await limitsFor(env, org), used: await usedFor(env, org, month()), pendingJobs: counts!.pendingJobs, failedJobs: counts!.failedJobs, pendingDeletions: deletions!.count };
}
export async function getFailedJobs(env: Env, auth: AuthSession): Promise<{ failures: Array<{ meetingId: string; generation: number; code: string; attempts: number; recordedAt: number; title: string | null }> }> {
  await membership(env, auth);
  const rows = await env.JOBS.prepare(`SELECT f.meeting_id AS meetingId, f.generation, f.code, f.attempts, f.recorded_at AS recordedAt, e.title
    FROM processing_failures f
    JOIN meeting_jobs j ON j.organization_id = f.organization_id AND j.meeting_id = f.meeting_id AND j.generation = f.generation
    JOIN meeting_heads h ON h.organization_id = j.organization_id AND h.meeting_id = j.meeting_id AND h.generation = j.generation
    LEFT JOIN calendar_events e ON e.organization_id = f.organization_id AND e.id = f.meeting_id
    WHERE f.organization_id = ? AND j.tombstoned = 0 AND h.tombstoned = 0 AND j.state IN ('pending', 'transcribed')
      AND NOT EXISTS (SELECT 1 FROM deleted_meetings d WHERE d.organization_id = j.organization_id AND d.meeting_id = j.meeting_id)
    ORDER BY f.recorded_at DESC, f.meeting_id LIMIT 50`).bind(auth.organizationId).all<{ meetingId: string; generation: number; code: string; attempts: number; recordedAt: number; title: string | null }>();
  return { failures: rows.results };
}
export async function getAuditEvents(env: Env, auth: AuthSession): Promise<{ events: Array<{ id: string; action: AuditAction; meetingId: string | null; actorEmail: string; createdAt: number }> }> {
  await membership(env, auth);
  const rows = await env.JOBS.prepare(`SELECT a.id, a.action, a.meeting_id AS meetingId, u.email AS actorEmail, a.created_at AS createdAt
    FROM audit_events a JOIN users u ON u.id = a.actor_user_id
    WHERE a.organization_id = ? ORDER BY a.created_at DESC, a.id DESC LIMIT 50`).bind(auth.organizationId)
    .all<{ id: string; action: AuditAction; meetingId: string | null; actorEmail: string; createdAt: number }>();
  return { events: rows.results };
}
export async function recordAudit(env: Env, auth: AuthSession, input: { action: AuditAction; meetingId?: string }): Promise<void> {
  await membership(env, auth);
  const value = object(input);
  if (Object.keys(value).some(key => key !== "action" && key !== "meetingId") || typeof input.action !== "string" || !(ACTIONS as readonly string[]).includes(input.action) || (input.meetingId !== undefined && (typeof input.meetingId !== "string" || !ID.test(input.meetingId)))) throw new HttpError(400, "Invalid audit event");
  const result = await env.JOBS.prepare(`INSERT INTO audit_events (id, organization_id, actor_user_id, meeting_id, action, created_at)
    SELECT ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM memberships WHERE organization_id = ? AND user_id = ?)`)
    .bind(crypto.randomUUID(), auth.organizationId, auth.userId, input.meetingId ?? null, input.action, Date.now(), auth.organizationId, auth.userId).run();
  if (result.meta.changes !== 1) throw new HttpError(403, "Workspace membership required");
}
