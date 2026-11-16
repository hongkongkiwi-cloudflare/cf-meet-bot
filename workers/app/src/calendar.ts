import { HttpError, object } from "./runtime.ts";
import type { Env } from "./runtime.ts";
import { decryptTokens } from "./auth.ts";
import { CALENDAR_RSVP_SCOPE } from "./calendar-lifecycle.ts";

export async function rsvpSettings(env: Env, org: string): Promise<{ enabled: boolean; writePermissionGranted: boolean; version: string | null }> {
  const row = await env.JOBS.prepare(`SELECT s.enabled, s.version FROM rsvp_settings s WHERE s.organization_id = ?
    AND EXISTS (SELECT 1 FROM memberships WHERE organization_id = s.organization_id AND user_id = s.owner_user_id AND role = 'owner')`)
    .bind(org).first<{ enabled: number; version: string }>();
  const connection = await env.JOBS.prepare("SELECT encrypted_tokens FROM oauth_connections WHERE organization_id = ? AND provider = 'google'")
    .bind(org).first<{ encrypted_tokens: string }>();
  let writePermissionGranted = false;
  if (connection) try {
    const tokens = await decryptTokens(env, org, "google", connection.encrypted_tokens);
    writePermissionGranted = tokens.scope.split(/\s+/).some(scope => [CALENDAR_RSVP_SCOPE, "https://www.googleapis.com/auth/calendar.events"].includes(scope));
  } catch { /* Invalid credentials require reconnection, not a write attempt. */ }
  return { enabled: row?.enabled === 1, writePermissionGranted, version: row?.version ?? null };
}
export async function saveRsvpSettings(env: Env, org: string, ownerId: string, value: unknown) {
  const body = object(value);
  if (Object.keys(body).some(key => key !== "enabled") || typeof body.enabled !== "boolean") throw new HttpError(400, "Provide an enabled boolean");
  if (body.enabled && !(await rsvpSettings(env, org)).writePermissionGranted) throw new HttpError(409, "Reconnect Google with calendar RSVP permission first");
  const result = await env.JOBS.prepare(`INSERT INTO rsvp_settings (organization_id, enabled, version, owner_user_id, updated_at)
    SELECT ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM memberships WHERE organization_id = ? AND user_id = ? AND role = 'owner')
    ON CONFLICT (organization_id) DO UPDATE SET enabled = excluded.enabled, version = excluded.version, owner_user_id = excluded.owner_user_id, updated_at = excluded.updated_at`)
    .bind(org, body.enabled ? 1 : 0, crypto.randomUUID(), ownerId, Date.now(), org, ownerId).run();
  if (result.meta.changes !== 1) throw new HttpError(403, "Workspace owner permission required");
  return rsvpSettings(env, org);
}

export async function calendarSettings(env: Env, org: string): Promise<{ lookaheadDays: number; reminderMinutes: number }> {
  const row = await env.JOBS.prepare("SELECT lookahead_days, reminder_minutes FROM calendar_settings WHERE organization_id = ?")
    .bind(org).first<{ lookahead_days: number; reminder_minutes: number }>();
  return row ? { lookaheadDays: row.lookahead_days, reminderMinutes: row.reminder_minutes } : { lookaheadDays: 30, reminderMinutes: 10 };
}

export async function saveCalendarSettings(env: Env, org: string, value: unknown): Promise<void> {
  const v = object(value);
  if (Object.keys(v).some(key => !["lookaheadDays", "reminderMinutes"].includes(key)) ||
    !Number.isInteger(v.lookaheadDays) || (v.lookaheadDays as number) < 1 || (v.lookaheadDays as number) > 90 ||
    !Number.isInteger(v.reminderMinutes) || (v.reminderMinutes as number) < 0 || (v.reminderMinutes as number) > 60) throw new HttpError(400, "Invalid calendar settings");
  await env.JOBS.prepare(`INSERT INTO calendar_settings (organization_id, lookahead_days, reminder_minutes) VALUES (?, ?, ?)
    ON CONFLICT (organization_id) DO UPDATE SET lookahead_days = excluded.lookahead_days, reminder_minutes = excluded.reminder_minutes`)
    .bind(org, v.lookaheadDays, v.reminderMinutes).run();
}

