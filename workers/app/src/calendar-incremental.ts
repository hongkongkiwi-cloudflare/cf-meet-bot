import { accessToken } from "./auth.ts";
import { normalizeCalendarEvent, validGoogleEventId } from "./calendar-lifecycle-policy.ts";
import { SCHEDULE_AUTHORIZATION } from "../../pipeline/src/ingestion-scheduling.ts";
import { boundedJson, hash, HttpError, object } from "./runtime.ts";
import type { Env, Statement } from "./runtime.ts";

export async function syncConnectedCalendars(env: Env): Promise<void> {
  const due = await env.JOBS.prepare(`SELECT c.organization_id FROM oauth_connections c
    LEFT JOIN calendar_sync_state s ON s.organization_id = c.organization_id AND s.calendar_id = 'primary'
    WHERE c.provider = 'google' AND (s.last_attempt_at IS NULL OR s.last_attempt_at <= ?)
    ORDER BY COALESCE(s.last_attempt_at, 0) LIMIT 3`).bind(Date.now() - 5 * 60_000).all<{ organization_id: string }>();
  for (const row of due.results) {
    try { await syncCalendarIncremental(env, row.organization_id); }
    catch { /* A later poll retries without exposing credentials or event content. */ }
  }
}

interface EventRow {
  googleId: string; id: string; title: string; start: string; end: string; meetUrl: string | null;
  status: string; attendees: string; organizer: string | null; etag: string | null;
  occurrenceKey: string; recurringId: string | null; originalStart: string | null;
}

export async function syncCalendarIncremental(env: Env, org: string, options: { fetch?: typeof fetch } = {}): Promise<{ fetched: number; saved: number }> {
  const connection = await env.JOBS.prepare("SELECT version FROM oauth_connections WHERE organization_id = ? AND provider = 'google'")
    .bind(org).first<{ version: string }>();
  if (!connection) throw new HttpError(409, "Connect google first");
  const token = await accessToken(env, org, "google");
  const now = Date.now(), claim = crypto.randomUUID();
  const acquired = await env.JOBS.prepare(`UPDATE oauth_connections SET sync_claim = ?, sync_until = ?
    WHERE organization_id = ? AND provider = 'google' AND version = ? AND (sync_claim IS NULL OR sync_until <= ?)
    RETURNING version`).bind(claim, now + 5 * 60_000, org, connection.version, now).first<{ version: string }>();
  if (!acquired) throw new HttpError(409, "Calendar sync is already in progress or Google connection changed");
  const version = acquired.version;
  const oauthFence = `EXISTS (SELECT 1 FROM oauth_connections WHERE organization_id = ? AND provider = 'google'
    AND version = ? AND sync_claim = ? AND sync_until > ?)`;
  const fence = `${oauthFence} AND EXISTS (SELECT 1 FROM calendar_sync_state WHERE organization_id = ? AND calendar_id = 'primary'
    AND connection_version = ? AND claim_id = ? AND claim_until > ?)`;
  const fenceValues = () => [org, version, claim, Date.now(), org, version, claim, Date.now()];
  const conflict = () => new HttpError(409, "Google connection or Calendar claim changed during sync");
  async function current(): Promise<void> {
    if (!await env.JOBS.prepare(`SELECT 1 WHERE ${fence}`).bind(...fenceValues()).first()) throw conflict();
  }
  function invalidation(): Statement {
    // Only revoke local authority here. The capture cron owns external stop requests.
    return env.JOBS.prepare(`UPDATE capture_schedules AS s SET status = 'invalidated'
      WHERE s.organization_id = ? AND s.status IN ('queued', 'dispatched', 'awaiting_admission', 'unknown') AND ${fence}
      AND NOT EXISTS (SELECT 1 FROM calendar_events e JOIN capture_policies p ON p.organization_id = e.organization_id
        JOIN oauth_connections c ON c.organization_id = e.organization_id AND c.provider = 'google'
        WHERE ${SCHEDULE_AUTHORIZATION} AND julianday(e.end_time, '+15 minutes') > julianday('now'))`)
      .bind(org, ...fenceValues());
  }
  try {
    await env.JOBS.prepare(`INSERT INTO calendar_sync_state (organization_id, calendar_id, connection_version, claim_id, claim_until, last_attempt_at)
      SELECT ?, 'primary', ?, ?, ?, ? WHERE ${oauthFence}
      ON CONFLICT (organization_id, calendar_id) DO UPDATE SET
        sync_token = CASE WHEN calendar_sync_state.connection_version = excluded.connection_version THEN calendar_sync_state.sync_token ELSE NULL END,
        bootstrap_page_token = CASE WHEN calendar_sync_state.connection_version = excluded.connection_version THEN calendar_sync_state.bootstrap_page_token ELSE NULL END,
        connection_version = excluded.connection_version, claim_id = excluded.claim_id, claim_until = excluded.claim_until, last_attempt_at = excluded.last_attempt_at
      WHERE calendar_sync_state.connection_version != excluded.connection_version OR calendar_sync_state.claim_id IS NULL OR calendar_sync_state.claim_until <= ?`)
      .bind(org, version, claim, now + 5 * 60_000, now, org, version, claim, Date.now(), Date.now()).run();
    await current();
    const state = await env.JOBS.prepare("SELECT sync_token, bootstrap_page_token FROM calendar_sync_state WHERE organization_id = ? AND calendar_id = 'primary' AND connection_version = ? AND claim_id = ?")
      .bind(org, version, claim).first<{ sync_token: string | null; bootstrap_page_token: string | null }>();
    if (!state) throw conflict();
    let syncToken = state.sync_token;
    const previous = await env.JOBS.prepare("SELECT MAX(synced_at) AS latest FROM calendar_events WHERE organization_id = ?")
      .bind(org).first<{ latest: number | null }>();
    const syncTime = Math.max(now, (previous?.latest ?? 0) + 1);
    let rows: EventRow[] = [], fetched = 0, saved = 0;
    // Cancellation splices compact rows mid-stream, so persistence is tracked per buffered row
    // object: index boundaries would skip unsaved events after a splice, and meeting-id sets
    // would drop later ordered updates (occurrence replacements) for the same meeting.
    let persistedRows = new WeakSet<EventRow>();
    let pageToken = syncToken === null ? state.bootstrap_page_token : null, terminalToken: string | null = null;
    let retried = false, pages = 0;
    const eventStatements = (row: EventRow): Statement[] => [
      env.JOBS.prepare(`INSERT INTO calendar_events (organization_id, id, google_event_id, title, start_time, end_time, meet_url, status, synced_at, attendees_json, organizer_email, connection_version, etag, occurrence_key, recurring_event_id, original_start_time, lifecycle_status)
        SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${fence}
        AND NOT EXISTS (SELECT 1 FROM deleted_meetings WHERE organization_id = ? AND meeting_id = ?)
        ON CONFLICT (organization_id, id) DO UPDATE SET google_event_id = excluded.google_event_id, title = excluded.title,
          rescheduled = CASE WHEN julianday(calendar_events.start_time) != julianday(excluded.start_time) OR julianday(calendar_events.end_time) != julianday(excluded.end_time) THEN 1 ELSE calendar_events.rescheduled END,
          start_time = excluded.start_time, end_time = excluded.end_time, meet_url = excluded.meet_url, status = excluded.status, synced_at = excluded.synced_at,
          attendees_json = excluded.attendees_json, organizer_email = excluded.organizer_email, connection_version = excluded.connection_version,
          etag = excluded.etag, occurrence_key = excluded.occurrence_key, recurring_event_id = excluded.recurring_event_id, original_start_time = excluded.original_start_time, lifecycle_status = excluded.lifecycle_status`)
        .bind(org, row.id, row.googleId, row.title, row.start, row.end, row.meetUrl, row.status, syncTime, row.attendees, row.organizer, version, row.etag, row.occurrenceKey, row.recurringId, row.originalStart, row.status, ...fenceValues(), org, row.id),
      env.JOBS.prepare(`INSERT INTO calendar_event_aliases (organization_id, google_event_id, meeting_id)
        SELECT ?, ?, ? WHERE ${fence} AND EXISTS (SELECT 1 FROM calendar_events WHERE organization_id = ? AND id = ? AND synced_at = ? AND connection_version = ?)
        ON CONFLICT (organization_id, google_event_id) DO UPDATE SET meeting_id = excluded.meeting_id`)
        .bind(org, row.googleId, row.id, ...fenceValues(), org, row.id, syncTime, version),
    ];
    // Bootstrap progress commits durably per page so calendars beyond one invocation's page bound
    // resume where they stopped; the delta path keeps its all-or-nothing end commit.
    const persistProgress = async (): Promise<void> => {
      await current();
      const statements: Statement[] = [];
      for (const row of rows) {
        if (persistedRows.has(row)) continue;
        if (await env.JOBS.prepare("SELECT 1 FROM deleted_meetings WHERE organization_id = ? AND meeting_id = ?").bind(org, row.id).first()) continue;
        saved++;
        persistedRows.add(row);
        statements.push(...eventStatements(row));
      }
      statements.push(env.JOBS.prepare(`UPDATE calendar_sync_state SET bootstrap_page_token = ? WHERE organization_id = ? AND calendar_id = 'primary' AND ${fence}`)
        .bind(pageToken!, org, ...fenceValues()));
      await env.JOBS.batch(statements);
      await current();
    };
    const cancelledIds = new Set<string>(), cancelledOccurrences = new Set<string>(), cancelledMeetings = new Set<string>();
    while (pages < 10) {
      await current();
      const url = new URL("https://www.googleapis.com/calendar/v3/calendars/primary/events");
      url.search = new URLSearchParams({ singleEvents: "true", showDeleted: "true", maxResults: "250",
        ...(syncToken === null ? {} : { syncToken }), ...(pageToken === null ? {} : { pageToken }) }).toString();
      let response: Response;
      try { response = await (options.fetch ?? fetch)(url, { method: "GET", redirect: "manual", headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20_000) }); }
      catch { throw new HttpError(502, "Calendar sync unavailable"); }
      await current();
      if (response.status === 410) {
        await response.body?.cancel();
        await env.JOBS.prepare(`UPDATE calendar_sync_state SET sync_token = NULL, bootstrap_page_token = NULL WHERE organization_id = ? AND calendar_id = 'primary' AND ${fence}`)
          .bind(org, ...fenceValues()).run();
        await current();
        if (retried) throw new HttpError(502, "Calendar cursor expired during full retry");
        retried = true; syncToken = null; pageToken = null; rows = []; fetched = 0; saved = 0; persistedRows = new WeakSet(); pages = 0;
        continue;
      }
      if (!response.ok) { await response.body?.cancel(); throw new HttpError(502, "Calendar sync rejected. Reconnect Google if permissions expired."); }
      const value = object(await boundedJson(response));
      if (!Array.isArray(value.items) || value.items.length > 250) throw new HttpError(502, "Invalid Calendar events response");
      pages++;
      for (const item of value.items) {
        fetched++;
        const event = object(item);
        if (!validGoogleEventId(event.id)) throw new HttpError(502, "Invalid Calendar event identity");
        let normalized: ReturnType<typeof normalizeCalendarEvent>;
        try { normalized = normalizeCalendarEvent(event); }
        catch {
          await env.JOBS.batch([env.JOBS.prepare(`UPDATE calendar_events SET lifecycle_status = 'invalid_event', status = 'invalid_event', capture_enabled = 0, synced_at = ?
            WHERE organization_id = ? AND (google_event_id = ? OR id IN (SELECT meeting_id FROM calendar_event_aliases WHERE organization_id = ? AND google_event_id = ?)) AND ${fence}`)
            .bind(syncTime, org, event.id, org, event.id, ...fenceValues()), invalidation()]);
          await current();
          continue;
        }
        const existing = await env.JOBS.prepare(`SELECT id FROM calendar_events WHERE organization_id = ? AND
          (google_event_id = ? OR occurrence_key = ? OR id IN (SELECT meeting_id FROM calendar_event_aliases WHERE organization_id = ? AND google_event_id = ?))
          UNION SELECT meeting_id AS id FROM calendar_event_aliases WHERE organization_id = ? AND google_event_id = ? LIMIT 1`)
          .bind(org, normalized.googleId, normalized.occurrenceKey, org, normalized.googleId, org, normalized.googleId).first<{ id: string }>();
        const buffered = rows.find(row => row.googleId === normalized.googleId || row.occurrenceKey === normalized.occurrenceKey || row.id === existing?.id);
        const id = existing?.id ?? buffered?.id ?? `cal_${await hash(normalized.occurrenceKey)}`;
        if (normalized.status === "cancelled") {
          cancelledIds.add(normalized.googleId); cancelledOccurrences.add(normalized.occurrenceKey); cancelledMeetings.add(id);
          rows = rows.filter(row => row.googleId !== normalized.googleId && row.occurrenceKey !== normalized.occurrenceKey && row.id !== id);
          // Sparse cancellations must revoke capture before later pages can fail or stall.
          await env.JOBS.batch([env.JOBS.prepare(`UPDATE calendar_events SET status = 'cancelled', lifecycle_status = 'cancelled', capture_enabled = 0, etag = ?, synced_at = ?
            WHERE organization_id = ? AND (google_event_id = ? OR occurrence_key = ? OR id = ? OR id IN
              (SELECT meeting_id FROM calendar_event_aliases WHERE organization_id = ? AND google_event_id = ?)) AND ${fence}`)
            .bind(normalized.etag, syncTime, org, normalized.googleId, normalized.occurrenceKey, id, org, normalized.googleId, ...fenceValues()), invalidation()]);
          await current();
          continue;
        }
        if (cancelledIds.has(normalized.googleId) || cancelledOccurrences.has(normalized.occurrenceKey) || cancelledMeetings.has(id)) continue;
        const attendees = Array.isArray(event.attendees) ? event.attendees.map(item => object(item)).filter(item => typeof item.email === "string")
          .map(item => ({ email: (item.email as string).toLowerCase(), responseStatus: typeof item.responseStatus === "string" ? item.responseStatus : "needsAction" })) : [];
        const declined = Array.isArray(event.attendees) && event.attendees.some(item => { const attendee = object(item); return attendee.self === true && attendee.responseStatus === "declined"; });
        const organizer = event.organizer ? object(event.organizer) : null;
        const row: EventRow = { googleId: normalized.googleId, id, title: typeof event.summary === "string" ? event.summary.slice(0, 1000) : "Untitled event",
          start: normalized.startTime!, end: normalized.endTime!, meetUrl: normalized.meetUrl, status: declined ? "declined" : normalized.status,
          attendees: JSON.stringify(attendees), organizer: typeof organizer?.email === "string" ? organizer.email.toLowerCase() : null,
          etag: normalized.etag, occurrenceKey: normalized.occurrenceKey, recurringId: typeof event.recurringEventId === "string" ? event.recurringEventId : null,
          originalStart: event.originalStartTime ? JSON.stringify(event.originalStartTime) : null };
        rows.push(row);
      }
      if (value.nextPageToken === undefined) {
        if (typeof value.nextSyncToken !== "string" || !value.nextSyncToken || value.nextSyncToken.length > 8192) throw new HttpError(502, "Missing terminal Calendar sync token");
        terminalToken = value.nextSyncToken;
        break;
      }
      if (typeof value.nextPageToken !== "string" || !value.nextPageToken || value.nextPageToken.length > 8192 || value.nextPageToken === pageToken) throw new HttpError(502, "Invalid Calendar pagination");
      pageToken = value.nextPageToken;
      if (syncToken === null) await persistProgress();
    }
    if (terminalToken === null) {
      // A bounded delta keeps its fail-closed page bound; bootstrap already persisted per page.
      if (syncToken !== null) throw new HttpError(422, "Calendar delta exceeds ten pages. No partial cursor was saved.");
      return { fetched, saved };
    }
    await current();
    const statements: Statement[] = [];
    for (const row of rows) {
      if (persistedRows.has(row)) continue;
      if (await env.JOBS.prepare("SELECT 1 FROM deleted_meetings WHERE organization_id = ? AND meeting_id = ?").bind(org, row.id).first()) continue;
      saved++;
      persistedRows.add(row);
      statements.push(...eventStatements(row));
    }
    statements.push(invalidation(), env.JOBS.prepare(`UPDATE calendar_sync_state SET sync_token = ?, bootstrap_page_token = NULL WHERE organization_id = ? AND calendar_id = 'primary' AND ${fence}`)
      .bind(terminalToken, org, ...fenceValues()));
    // D1 batches are transactional: an event or alias failure cannot commit the cursor.
    await env.JOBS.batch(statements);
    await current();
    return { fetched, saved };
  } finally {
    await env.JOBS.prepare("UPDATE calendar_sync_state SET claim_id = NULL, claim_until = NULL WHERE organization_id = ? AND calendar_id = 'primary' AND connection_version = ? AND claim_id = ?")
      .bind(org, version, claim).run();
    await env.JOBS.prepare("UPDATE oauth_connections SET sync_claim = NULL, sync_until = NULL WHERE organization_id = ? AND provider = 'google' AND version = ? AND sync_claim = ?")
      .bind(org, version, claim).run();
  }
}
