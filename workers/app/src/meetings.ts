import { accessToken } from "./auth.ts";
import { calendarSettings } from "./calendar.ts";
import { normalizeCalendarEvent } from "./calendar-lifecycle-policy.ts";
import { reconcileInvitation } from "./calendar-lifecycle.ts";
import { invalidateSchedules } from "./capture-scheduling.ts";
import { boundedJson, hash, HttpError, object } from "./runtime.ts";
import type { Env } from "./runtime.ts";
import { validateSummary, validateTranscript, objectPrefix } from "../../pipeline/src/validation.ts";
import type { Summary, Transcript } from "../../pipeline/src/contracts.ts";
export interface Meeting { id: string; title: string; startTime: string | null; endTime: string | null; meetUrl: string | null; status: string; generation: number; calendarStatus?: string | null; joinable?: boolean; lifecycleStatus?: string | null; rescheduled?: boolean }
interface Row { id: string; title: string | null; start_time: string | null; end_time: string | null; meet_url: string | null; status: string | null; generation: number | null; state: string | null; lifecycle_status?: string | null; rescheduled?: number | null; original_start_time?: string | null }
const SELECT = `SELECT e.id, e.title, e.start_time, e.end_time, e.meet_url, e.status, h.generation, j.state, e.lifecycle_status, e.rescheduled, e.original_start_time
  FROM calendar_events e LEFT JOIN meeting_heads h ON h.organization_id = e.organization_id AND h.meeting_id = e.id AND h.tombstoned = 0
  LEFT JOIN meeting_jobs j ON j.organization_id = h.organization_id AND j.meeting_id = h.meeting_id AND j.generation = h.generation AND j.tombstoned = 0
  WHERE e.organization_id = ? AND NOT EXISTS (SELECT 1 FROM deleted_meetings d WHERE d.organization_id = e.organization_id AND d.meeting_id = e.id)`;
function meeting(row: Row, lifecycle = true): Meeting {
  const value: Meeting = { id: row.id, title: row.title ?? "Recorded meeting", startTime: row.start_time, endTime: row.end_time, meetUrl: row.meet_url, status: row.state ?? row.status ?? "pending", generation: row.generation ?? 1 };
  if (!lifecycle) return value;
  let joinable = false, movedOccurrence = false;
  try {
    joinable = normalizeCalendarEvent({ id: row.id, status: row.status === "tentative" ? "tentative" : "confirmed", start: { dateTime: row.start_time }, end: { dateTime: row.end_time }, hangoutLink: row.meet_url }).joinable;
  } catch { /* Recorded-only and date-only meetings cannot be joined. */ }
  if (row.original_start_time && row.start_time) try {
    const original = object(JSON.parse(row.original_start_time));
    const start = original.dateTime ?? original.date;
    movedOccurrence = typeof start === "string" && Number.isFinite(Date.parse(start)) && Date.parse(start) !== Date.parse(row.start_time);
  } catch { /* Legacy rows may not have recurrence metadata. */ }
  return { ...value, calendarStatus: row.status, joinable: joinable && !["cancelled", "declined", "out_of_window", "invalid_event"].includes(row.status ?? ""), lifecycleStatus: row.lifecycle_status ?? null, rescheduled: row.rescheduled === 1 || movedOccurrence };
}
export async function listMeetings(env: Env, org: string): Promise<Meeting[]> {
  const rows = await env.JOBS.prepare(`${SELECT} AND e.status != 'out_of_window' UNION ALL SELECT h.meeting_id AS id, NULL, NULL, NULL, NULL, NULL, h.generation, j.state, NULL, NULL, NULL
    FROM meeting_heads h JOIN meeting_jobs j ON j.organization_id = h.organization_id AND j.meeting_id = h.meeting_id AND j.generation = h.generation
    WHERE h.organization_id = ? AND h.tombstoned = 0 AND j.tombstoned = 0 AND NOT EXISTS (SELECT 1 FROM calendar_events e WHERE e.organization_id = h.organization_id AND e.id = h.meeting_id)
    ORDER BY start_time DESC LIMIT 500`).bind(org, org).all<Row>();
  return rows.results.map(row => meeting(row));
}
export async function upcomingMeetings(env: Env, org: string, lookaheadDays: number): Promise<Meeting[]> {
  const rows = await env.JOBS.prepare(`${SELECT} AND e.status NOT IN ('cancelled', 'declined', 'out_of_window', 'invalid_event')
    AND EXISTS (SELECT 1 FROM oauth_connections WHERE organization_id = e.organization_id AND provider = 'google')`).bind(org).all<Row>();
  const now = Date.now();
  const horizon = now + lookaheadDays * 86400_000;
  return rows.results.filter(row => {
    const timed = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/i;
    if (!row.start_time || !row.end_time || !timed.test(row.start_time) || !timed.test(row.end_time)) return false;
    const start = Date.parse(row.start_time), end = Date.parse(row.end_time);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < now || start >= horizon || end <= start || !row.meet_url) return false;
    try { const url = new URL(row.meet_url); return url.protocol === "https:" && url.hostname === "meet.google.com" && !url.port && !url.username && !url.password && /^\/[a-z]{3}-[a-z]{4}-[a-z]{3}$/.test(url.pathname); }
    catch { return false; }
  }).sort((a, b) => Date.parse(a.start_time!) - Date.parse(b.start_time!)).map(row => meeting(row, false));
}
export async function getMeeting(env: Env, org: string, id: string): Promise<Meeting> {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id)) throw new HttpError(404, "Meeting not found");
  if (await env.JOBS.prepare("SELECT 1 FROM deleted_meetings WHERE organization_id = ? AND meeting_id = ?").bind(org, id).first()) throw new HttpError(404, "Meeting not found");
  const row = await env.JOBS.prepare(`${SELECT} AND e.id = ?`).bind(org, id).first<Row>();
  if (row) return meeting(row);
  const recorded = await env.JOBS.prepare(`SELECT h.meeting_id AS id, h.generation, j.state FROM meeting_heads h JOIN meeting_jobs j
    ON j.organization_id = h.organization_id AND j.meeting_id = h.meeting_id AND j.generation = h.generation
    WHERE h.organization_id = ? AND h.meeting_id = ? AND h.tombstoned = 0 AND j.tombstoned = 0`).bind(org, id).first<Row>();
  if (!recorded) throw new HttpError(404, "Meeting not found");
  return meeting({ ...recorded, title: null, start_time: null, end_time: null, meet_url: null, status: null });
}
export async function artifacts(env: Env, org: string, meeting: Meeting): Promise<{ transcript: Transcript | null; summary: Summary | null }> {
  const row = await env.JOBS.prepare(`SELECT j.transcript_key, j.summary_key FROM meeting_jobs j JOIN meeting_heads h
    ON h.organization_id = j.organization_id AND h.meeting_id = j.meeting_id AND h.generation = j.generation
    WHERE j.organization_id = ? AND j.meeting_id = ? AND j.generation = ? AND j.state = 'ready' AND h.tombstoned = 0 AND j.tombstoned = 0`)
    .bind(org, meeting.id, meeting.generation).first<{ transcript_key: string; summary_key: string }>();
  if (!row) return { transcript: null, summary: null };
  const prefix = objectPrefix({ organizationId: org, meetingId: meeting.id, generation: meeting.generation });
  if (row.transcript_key !== `${prefix}transcript.json` || row.summary_key !== `${prefix}summary.json`) throw new Error("Invalid artifact references");
  async function read(key: string): Promise<unknown> {
    const item = await env.ARTIFACTS.get(key);
    if (!item || item.size > 2 * 1024 * 1024) throw new HttpError(502, "Meeting artifact unavailable");
    const bytes = await item.arrayBuffer();
    if (bytes.byteLength > 2 * 1024 * 1024) throw new HttpError(502, "Meeting artifact oversized");
    return JSON.parse(new TextDecoder().decode(bytes));
  }
  const transcript = await read(row.transcript_key);
  validateTranscript(transcript);
  const summary = await read(row.summary_key);
  validateSummary(summary, transcript);
  return { transcript, summary };
}
export async function syncOptedInCalendars(env: Env): Promise<void> {
  const due = await env.JOBS.prepare(`SELECT s.organization_id FROM rsvp_settings s JOIN oauth_connections c ON c.organization_id = s.organization_id AND c.provider = 'google'
    JOIN memberships m ON m.organization_id = s.organization_id AND m.user_id = s.owner_user_id AND m.role = 'owner'
    WHERE s.enabled = 1 AND (s.last_sync_at IS NULL OR s.last_sync_at <= ?) ORDER BY COALESCE(s.last_sync_at, 0) LIMIT 3`)
    .bind(Date.now() - 5 * 60_000).all<{ organization_id: string }>();
  for (const row of due.results) {
    const claimed = await env.JOBS.prepare(`UPDATE rsvp_settings SET last_sync_at = ? WHERE organization_id = ? AND enabled = 1 AND (last_sync_at IS NULL OR last_sync_at <= ?)`)
      .bind(Date.now(), row.organization_id, Date.now() - 5 * 60_000).run();
    if (claimed.meta.changes !== 1) continue;
    try { await syncCalendar(env, row.organization_id); }
    catch { /* The next bounded sync retries without exposing provider or credential details. */ }
  }
}

export async function syncCalendar(env: Env, org: string): Promise<{ fetched: number; saved: number }> {
  // Pin the connection version before reading the token so the claim cannot adopt a
  // replacement installation (for example after an ownership transfer) mid-sync.
  const installed = await env.JOBS.prepare("SELECT version FROM oauth_connections WHERE organization_id = ? AND provider = 'google'").bind(org).first<{ version: string }>();
  const token = await accessToken(env, org, "google");
  const now = Date.now();
  const claim = crypto.randomUUID();
  const acquired = await env.JOBS.prepare(`UPDATE oauth_connections SET sync_claim = ?, sync_until = ? WHERE organization_id = ? AND provider = 'google'
    AND version = ? AND (sync_claim IS NULL OR sync_until <= ?) RETURNING version`).bind(claim, now + 5 * 60_000, org, installed?.version ?? "", now).first<{ version: string }>();
  if (!acquired) throw new HttpError(409, "Calendar sync is already in progress or Google was disconnected");
  try {
  const { lookaheadDays } = await calendarSettings(env, org);
  const horizon = now + lookaheadDays * 86400_000;
  const previous = await env.JOBS.prepare("SELECT MAX(synced_at) AS latest FROM calendar_events WHERE organization_id = ?").bind(org).first<{ latest: number | null }>();
  const syncTime = Math.max(now, (previous?.latest ?? 0) + 1);
  const rows: Array<{ googleId: string; id: string; title: string; start: string; end: string; meetUrl: string | null; status: string; attendees: string; organizer: string | null; etag: string | null; occurrenceKey: string; recurringId: string | null; originalStart: string | null }> = [];
  const invitationIds: string[] = [];
  const cancelledIds = new Set<string>();
  const cancelledOccurrences = new Set<string>();
  let pageToken: string | undefined;
  let fetched = 0;
  for (let page = 0; page < 10; page++) {
    const url = new URL("https://www.googleapis.com/calendar/v3/calendars/primary/events");
    url.search = new URLSearchParams({ timeMin: new Date(now).toISOString(), timeMax: new Date(horizon).toISOString(), singleEvents: "true", showDeleted: "true", orderBy: "startTime", maxResults: "250", ...(pageToken ? { pageToken } : {}) }).toString();
    let response: Response;
    try { response = await fetch(url, { redirect: "manual", headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20_000) }); }
    catch { throw new HttpError(502, "Calendar sync unavailable; no events were changed"); }
    if (!response.ok) throw new HttpError(502, "Calendar sync rejected. Reconnect Google if permissions expired.");
    const value = object(await boundedJson(response));
    if (!Array.isArray(value.items)) throw new HttpError(502, "Invalid Calendar events response");
    for (const item of value.items) {
      fetched++;
      const event = object(item);
      if (typeof event.id !== "string") throw new HttpError(502, "Invalid Calendar event identity");
      let normalized: ReturnType<typeof normalizeCalendarEvent>;
      try { normalized = normalizeCalendarEvent(event); }
      catch {
        await env.JOBS.prepare(`UPDATE calendar_events SET lifecycle_status = 'invalid_event', status = 'invalid_event', capture_enabled = 0, synced_at = ?
          WHERE organization_id = ? AND (google_event_id = ? OR id IN (SELECT meeting_id FROM calendar_event_aliases WHERE organization_id = ? AND google_event_id = ?))
          AND EXISTS (SELECT 1 FROM oauth_connections WHERE organization_id = ? AND provider = 'google' AND version = ? AND sync_claim = ? AND sync_until > ?)`)
          .bind(syncTime, org, event.id, org, event.id, org, acquired.version, claim, Date.now()).run();
        await invalidateSchedules(env, org);
        continue;
      }
      if (normalized.status === "cancelled") {
        cancelledIds.add(normalized.googleId);
        cancelledOccurrences.add(normalized.occurrenceKey);
        for (let index = rows.length - 1; index >= 0; index--) if (rows[index].googleId === normalized.googleId || rows[index].occurrenceKey === normalized.occurrenceKey) rows.splice(index, 1);
        await env.JOBS.prepare(`UPDATE calendar_events SET status = 'cancelled', lifecycle_status = 'cancelled', etag = ?, synced_at = ?
          WHERE organization_id = ? AND (google_event_id = ? OR occurrence_key = ? OR id IN
            (SELECT meeting_id FROM calendar_event_aliases WHERE organization_id = ? AND google_event_id = ?))
          AND EXISTS (SELECT 1 FROM oauth_connections WHERE organization_id = ? AND provider = 'google' AND version = ? AND sync_claim = ? AND sync_until > ?)`)
          .bind(normalized.etag, syncTime, org, normalized.googleId, normalized.occurrenceKey, org, normalized.googleId, org, acquired.version, claim, Date.now()).run();
        await invalidateSchedules(env, org);
        continue;
      }
      if (cancelledIds.has(normalized.googleId) || cancelledOccurrences.has(normalized.occurrenceKey)) continue;
      const existing = await env.JOBS.prepare(`SELECT id FROM calendar_events WHERE organization_id = ? AND
        (google_event_id = ? OR occurrence_key = ? OR id IN (SELECT meeting_id FROM calendar_event_aliases WHERE organization_id = ? AND google_event_id = ?)) LIMIT 1`)
        .bind(org, normalized.googleId, normalized.occurrenceKey, org, normalized.googleId).first<{ id: string }>();
      const declined = Array.isArray(event.attendees) && event.attendees.some(attendee => {
        const value = object(attendee);
        return value.self === true && value.responseStatus === "declined";
      });
      if (["needsAction", "tentative"].includes(normalized.selfAttendee?.responseStatus ?? "") && Date.parse(normalized.endTime!) > now) invitationIds.push(normalized.googleId);
      const attendees = Array.isArray(event.attendees) ? event.attendees.map(item => object(item)).filter(item => typeof item.email === "string").map(item => ({ email: (item.email as string).toLowerCase(), responseStatus: typeof item.responseStatus === "string" ? item.responseStatus : "needsAction" })) : [];
      const organizer = event.organizer ? object(event.organizer) : null;
      rows.push({ googleId: normalized.googleId, id: existing?.id ?? `cal_${await hash(normalized.occurrenceKey)}`, title: typeof event.summary === "string" ? event.summary.slice(0, 1000) : "Untitled event", start: normalized.startTime!, end: normalized.endTime!, meetUrl: normalized.meetUrl, status: declined ? "declined" : normalized.status, attendees: JSON.stringify(attendees), organizer: typeof organizer?.email === "string" ? organizer.email.toLowerCase() : null,
        etag: normalized.etag, occurrenceKey: normalized.occurrenceKey, recurringId: typeof event.recurringEventId === "string" ? event.recurringEventId : null,
        originalStart: event.originalStartTime ? JSON.stringify(event.originalStartTime) : null });
    }
    if (value.nextPageToken === undefined) break;
    if (typeof value.nextPageToken !== "string" || !value.nextPageToken || value.nextPageToken === pageToken) throw new HttpError(502, "Invalid Calendar pagination");
    pageToken = value.nextPageToken;
    if (page === 9) throw new HttpError(422, `Calendar exceeds 2500 events in ${lookaheadDays} days. No partial sync was saved.`);
  }
  const statements = rows.flatMap(row => [env.JOBS.prepare(`INSERT INTO calendar_events (organization_id, id, google_event_id, title, start_time, end_time, meet_url, status, synced_at, attendees_json, organizer_email, connection_version, etag, occurrence_key, recurring_event_id, original_start_time, lifecycle_status)
    SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM oauth_connections WHERE organization_id = ? AND provider = 'google' AND version = ? AND sync_claim = ? AND sync_until > ?)
    AND NOT EXISTS (SELECT 1 FROM deleted_meetings d WHERE d.organization_id = ? AND d.meeting_id = ?)
    ON CONFLICT (organization_id, id) DO UPDATE SET google_event_id = excluded.google_event_id, title = excluded.title,
    rescheduled = CASE WHEN julianday(calendar_events.start_time) != julianday(excluded.start_time) OR julianday(calendar_events.end_time) != julianday(excluded.end_time) THEN 1 ELSE calendar_events.rescheduled END,
    start_time = excluded.start_time, end_time = excluded.end_time, meet_url = excluded.meet_url, status = excluded.status, synced_at = excluded.synced_at,
    attendees_json = excluded.attendees_json, organizer_email = excluded.organizer_email, connection_version = excluded.connection_version,
    etag = excluded.etag, occurrence_key = excluded.occurrence_key, recurring_event_id = excluded.recurring_event_id, original_start_time = excluded.original_start_time, lifecycle_status = excluded.lifecycle_status`)
    .bind(org, row.id, row.googleId, row.title, row.start, row.end, row.meetUrl, row.status, syncTime, row.attendees, row.organizer, acquired.version, row.etag, row.occurrenceKey, row.recurringId, row.originalStart, row.status, org, acquired.version, claim, Date.now(), org, row.id),
    env.JOBS.prepare(`INSERT INTO calendar_event_aliases (organization_id, google_event_id, meeting_id)
      SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM calendar_events WHERE organization_id = ? AND id = ? AND synced_at = ? AND connection_version = ?)
      ON CONFLICT (organization_id, google_event_id) DO UPDATE SET meeting_id = excluded.meeting_id`)
      .bind(org, row.googleId, row.id, org, row.id, syncTime, acquired.version)]);
  for (let offset = 0; offset < statements.length; offset += 80) await env.JOBS.batch(statements.slice(offset, offset + 80));
  await env.JOBS.prepare(`UPDATE calendar_events SET status = 'out_of_window', lifecycle_status = 'out_of_window', capture_enabled = 0
    WHERE organization_id = ? AND status != 'cancelled' AND julianday(start_time) >= julianday(?) AND julianday(start_time) < julianday(?) AND synced_at < ?
    AND EXISTS (SELECT 1 FROM oauth_connections WHERE organization_id = ? AND provider = 'google' AND version = ? AND sync_claim = ? AND sync_until > ?)`)
    .bind(org, new Date(now).toISOString(), new Date(horizon).toISOString(), syncTime, org, acquired.version, claim, Date.now()).run();
  const current = await env.JOBS.prepare("SELECT 1 AS live FROM oauth_connections WHERE organization_id = ? AND provider = 'google' AND version = ? AND sync_claim = ? AND sync_until > ?")
    .bind(org, acquired.version, claim, Date.now()).first();
  if (!current) throw new HttpError(409, "Google connection changed during sync. Reconnect and sync again.");
  await invalidateSchedules(env, org);
  for (const eventId of invitationIds.slice(0, 3)) {
    if (Date.now() > now + 3 * 60_000) break;
    await reconcileInvitation(env, org, eventId);
  }
  return { fetched, saved: rows.length };
  } finally {
    await env.JOBS.prepare("UPDATE oauth_connections SET sync_claim = NULL, sync_until = NULL WHERE organization_id = ? AND provider = 'google' AND version = ? AND sync_claim = ?")
      .bind(org, acquired.version, claim).run();
  }
}
