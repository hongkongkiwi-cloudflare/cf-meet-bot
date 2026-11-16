import { accessToken, decryptTokens } from "./auth.ts";
import { boundedJson, HttpError } from "./runtime.ts";
import type { Env } from "./runtime.ts";
import { buildSelfRsvpPatch, normalizeCalendarEvent, rsvpDecision, validGoogleEventId } from "./calendar-lifecycle-policy.ts";
import type { NormalizedCalendarEvent } from "./calendar-lifecycle-policy.ts";

export const CALENDAR_RSVP_SCOPE = "https://www.googleapis.com/auth/calendar.events.owned";
export type RsvpStatus = "accepted" | "skipped" | "reconnect" | "unknown" | "failed";
export interface RsvpResult { status: RsvpStatus }
export interface RsvpOptions { fetch?: typeof fetch }
interface Settings { version: string }
interface Connection { version: string; encrypted_tokens: string }
interface Operation { id: string; status: string; claim_until: number; dispatched_at: number | null }
const LEASE_MS = 60_000;

async function settings(env: Env, org: string): Promise<Settings | null> {
  return env.JOBS.prepare(`SELECT s.version FROM rsvp_settings s WHERE s.organization_id = ? AND s.enabled = 1
    AND EXISTS (SELECT 1 FROM memberships m WHERE m.organization_id = s.organization_id AND m.user_id = s.owner_user_id AND m.role = 'owner')`)
    .bind(org).first<Settings>();
}
async function connection(env: Env, org: string): Promise<Connection | null> {
  return env.JOBS.prepare("SELECT version, encrypted_tokens FROM oauth_connections WHERE organization_id = ? AND provider = 'google'")
    .bind(org).first<Connection>();
}
async function finish(env: Env, id: string, status: RsvpStatus, event?: NormalizedCalendarEvent): Promise<RsvpResult> {
  await env.JOBS.prepare(`UPDATE rsvp_operations SET status = ?, self_response = COALESCE(?, self_response), updated_at = ?, claim_until = ?
    WHERE id = ? AND status IN ('pending', 'unknown')`)
    .bind(status, event?.selfAttendee?.responseStatus ?? null, Date.now(), Date.now(), id).run();
  return { status };
}
async function providerEvent(request: typeof fetch, url: string, token: string, eventId: string): Promise<NormalizedCalendarEvent> {
  const response = await request(url, { method: "GET", redirect: "manual", headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20_000) });
  if (response.status === 401 || response.status === 403) { await response.body?.cancel(); throw new HttpError(409, "Reconnect calendar authorization"); }
  if (!response.ok) { await response.body?.cancel(); throw new Error("Calendar request failed"); }
  const event = normalizeCalendarEvent(await boundedJson(response, 256 * 1024));
  if (event.googleId !== eventId) throw new Error("Calendar identity mismatch");
  return event;
}

// Only primary-calendar invitations are writable. No caller-provided URL or attendee identity is accepted.
export async function reconcileInvitation(env: Env, org: string, googleEventId: string, options: RsvpOptions = {}): Promise<RsvpResult> {
  if (!validGoogleEventId(googleEventId) || googleEventId === "." || googleEventId === "..") throw new HttpError(400, "Invalid calendar event ID");
  const policy = await settings(env, org);
  if (!policy) return { status: "skipped" };
  const installed = await connection(env, org);
  if (!installed) return { status: "reconnect" };
  const request = options.fetch ?? fetch;
  const url = `https://www.googleapis.com/calendar/v3/calendars/primary/events/${encodeURIComponent(googleEventId)}`;
  let token: string, writeScopeGranted: boolean;
  try {
    token = await accessToken(env, org, "google");
    const current = await connection(env, org);
    if (!current || current.version !== installed.version) return { status: "skipped" };
    const tokens = await decryptTokens(env, org, "google", current.encrypted_tokens);
    if (tokens.access_token !== token) return { status: "skipped" };
    writeScopeGranted = tokens.scope.split(/\s+/).some(scope => [CALENDAR_RSVP_SCOPE, "https://www.googleapis.com/auth/calendar.events"].includes(scope));
  } catch { return { status: "reconnect" }; }

  const inflight = await env.JOBS.prepare(`SELECT id, status, claim_until, dispatched_at FROM rsvp_operations
    WHERE organization_id = ? AND google_event_id = ? AND status IN ('pending', 'unknown')`)
    .bind(org, googleEventId).first<Operation>();
  if (inflight) {
    if (inflight.status === "pending" && inflight.claim_until > Date.now()) return { status: "skipped" };
    // A crashed or ambiguous write is read back on a later sync, never replayed automatically.
    const claim = await env.JOBS.prepare(`UPDATE rsvp_operations SET status = 'unknown', claim_until = ?, updated_at = ?
      WHERE id = ? AND claim_until <= ? AND status IN ('pending', 'unknown')`)
      .bind(Date.now() + LEASE_MS, Date.now(), inflight.id, Date.now()).run();
    if (claim.meta.changes !== 1) return { status: "unknown" };
    try {
      const event = await providerEvent(request, url, token, googleEventId);
      return await finish(env, inflight.id, event.selfAttendee?.responseStatus === "accepted" ? "accepted" : "skipped", event);
    } catch { return await finish(env, inflight.id, "unknown"); }
  }

  let event: NormalizedCalendarEvent;
  try { event = await providerEvent(request, url, token, googleEventId); }
  catch (error) { return { status: error instanceof HttpError && error.status === 409 ? "reconnect" : "failed" }; }
  for (let attempt = 0; attempt < 2; attempt++) {
    const decision = rsvpDecision(event, { enabled: true, writeScopeGranted }, Date.now());
    const id = crypto.randomUUID();
    const inserted = await env.JOBS.prepare(`INSERT OR IGNORE INTO rsvp_operations
      (id, organization_id, google_event_id, etag, policy_version, connection_version, self_response, status, claim_until, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(id, org, googleEventId, event.etag ?? "", policy.version, installed.version, event.selfAttendee?.responseStatus ?? null,
        decision === "accept" ? "pending" : decision === "reconnect" ? "reconnect" : "skipped", Date.now() + LEASE_MS, Date.now(), Date.now()).run();
    let operationId: string = id;
    if (inserted.meta.changes !== 1) {
      if (decision !== "accept") return { status: "skipped" };
      const reclaimed = await env.JOBS.prepare(`UPDATE rsvp_operations SET status = 'pending', retryable = 0, claim_until = ?, updated_at = ?
        WHERE organization_id = ? AND google_event_id = ? AND etag = ? AND policy_version = ? AND connection_version = ?
        AND status = 'failed' AND retryable = 1 AND claim_until <= ?
        AND NOT EXISTS (SELECT 1 FROM rsvp_operations WHERE organization_id = ? AND google_event_id = ? AND status IN ('pending', 'unknown'))
        RETURNING id`).bind(Date.now() + LEASE_MS, Date.now(), org, googleEventId, event.etag, policy.version, installed.version, Date.now(), org, googleEventId).first<{ id: string }>();
      if (!reclaimed) return { status: "skipped" };
      operationId = reclaimed.id;
    }
    if (decision !== "accept") return { status: decision === "reconnect" ? "reconnect" : "skipped" };
    // This local CAS also records the write boundary; remote changes after it require reconciliation.
    const ready = await env.JOBS.prepare(`UPDATE rsvp_operations SET dispatched_at = ?, updated_at = ? WHERE id = ? AND status = 'pending'
      AND claim_until > ? AND EXISTS (SELECT 1 FROM oauth_connections WHERE organization_id = ? AND provider = 'google' AND version = ?)
      AND EXISTS (SELECT 1 FROM rsvp_settings s JOIN memberships m ON m.organization_id = s.organization_id AND m.user_id = s.owner_user_id
        WHERE s.organization_id = ? AND s.enabled = 1 AND s.version = ? AND m.role = 'owner')`)
      .bind(Date.now(), Date.now(), operationId, Date.now(), org, installed.version, org, policy.version).run();
    if (ready.meta.changes !== 1) return await finish(env, operationId, "skipped", event);
    let response: Response;
    try {
      response = await request(`${url}?sendUpdates=all`, { method: "PATCH", redirect: "manual", signal: AbortSignal.timeout(20_000),
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "If-Match": event.etag! }, body: JSON.stringify(buildSelfRsvpPatch(event)) });
    } catch { return await finish(env, operationId, "unknown", event); }
    if (response.ok) {
      try {
        const saved = normalizeCalendarEvent(await boundedJson(response, 256 * 1024));
        if (saved.googleId === googleEventId && saved.status !== "cancelled" && saved.selfAttendee?.email === event.selfAttendee!.email && saved.selfAttendee.responseStatus === "accepted") return await finish(env, operationId, "accepted", saved);
      } catch { /* A successful transport does not prove the attendee response changed. */ }
      return await finish(env, operationId, "unknown", event);
    }
    await response.body?.cancel();
    if (response.status === 429) {
      await env.JOBS.prepare(`UPDATE rsvp_operations SET status = 'failed', retryable = 1, claim_until = ?, updated_at = ? WHERE id = ? AND status = 'pending'`)
        .bind(Date.now() + LEASE_MS, Date.now(), operationId).run();
      return { status: "failed" };
    }
    if (response.status === 412) {
      await finish(env, operationId, "skipped", event);
      if (attempt === 1) return { status: "skipped" };
      const currentPolicy = await settings(env, org), currentConnection = await connection(env, org);
      if (currentPolicy?.version !== policy.version || currentConnection?.version !== installed.version) return { status: "skipped" };
      try { event = await providerEvent(request, url, token, googleEventId); }
      catch (error) { return { status: error instanceof HttpError && error.status === 409 ? "reconnect" : "failed" }; }
      continue;
    }
    return await finish(env, operationId, response.status === 401 || response.status === 403 ? "reconnect" : response.status >= 500 || response.status === 408 ? "unknown" : "failed", event);
  }
  return { status: "skipped" };
}
