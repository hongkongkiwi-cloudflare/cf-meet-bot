import assert from "node:assert/strict";
import test from "node:test";
import type { TestContext } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { saveTokens } from "../src/auth.ts";
import { syncCalendarIncremental } from "../src/calendar-incremental.ts";
import { getMeeting, listMeetings, upcomingMeetings } from "../src/meetings.ts";
import type { Database, Env, Statement } from "../src/runtime.ts";

const NOW = Date.parse("2031-01-15T12:00:00Z");
const DAY = 86400_000;
const MEET = "https://meet.google.com/abc-defg-hij";
const READ_SCOPE = "https://www.googleapis.com/auth/calendar.events.readonly";
const iso = (milliseconds: number) => new Date(milliseconds).toISOString();
function event(id: string, start = NOW + 3600_000) {
  return { id, summary: id, status: "confirmed", etag: '"v1"', start: { dateTime: iso(start) }, end: { dateTime: iso(start + 3600_000) }, hangoutLink: MEET };
}
function fixture(t: TestContext) {
  t.mock.timers.reset();
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const sqlite = new DatabaseSync(":memory:");
  t.after(() => sqlite.close());
  const migrations = new URL("../../pipeline/migrations/", import.meta.url);
  for (const name of readdirSync(migrations).filter(name => name.endsWith(".sql")).sort()) sqlite.exec(readFileSync(new URL(name, migrations), "utf8"));
  class Query implements Statement {
    values: unknown[] = [];
    readonly sql: string;
    constructor(sql: string) { this.sql = sql; }
    bind(...values: unknown[]) { this.values = values; return this; }
    first<T>() { return Promise.resolve((sqlite.prepare(this.sql).get(...this.values as never[]) ?? null) as T | null); }
    all<T>() { return Promise.resolve({ results: sqlite.prepare(this.sql).all(...this.values as never[]) as T[] }); }
    run() { return Promise.resolve({ meta: { changes: Number(sqlite.prepare(this.sql).run(...this.values as never[]).changes) } }); }
  }
  let batchTail: Promise<unknown> = Promise.resolve();
  const db: Database = { prepare: sql => new Query(sql), batch(queries) {
    const result = batchTail.then(async () => {
      sqlite.exec("BEGIN");
      try { const result = []; for (const query of queries) result.push(await query.run()); sqlite.exec("COMMIT"); return result; }
      catch (error) { sqlite.exec("ROLLBACK"); throw error; }
    });
    batchTail = result.catch(() => {});
    return result;
  } };
  sqlite.exec("INSERT INTO users VALUES ('u','sub','owner@example.com',1); INSERT INTO organizations VALUES ('org','Workspace','u'); INSERT INTO memberships VALUES ('org','u','owner'); INSERT INTO organizations VALUES ('other','Other',NULL)");
  const env: Env = { JOBS: db, ARTIFACTS: { async get() { assert.fail("Calendar sync must not read recording artifacts"); } }, APP_ORIGIN: "https://app.example.com", GOOGLE_CLIENT_ID: "client", GOOGLE_CLIENT_SECRET: "secret", LINEAR_CLIENT_ID: "linear", LINEAR_CLIENT_SECRET: "secret", TOKEN_ENCRYPTION_KEY: btoa("k".repeat(32)) };
  const provider = t.mock.fn<typeof fetch>(async () => { assert.fail("Unexpected Calendar request"); });
  t.mock.method(globalThis, "fetch", async () => { assert.fail("Provider requests must use the injected fetch"); });
  async function connect(org = "org", token = "calendar-test-token", scope = READ_SCOPE) {
    await saveTokens(env, org, "google", { access_token: token, expires_at: NOW + DAY, scope });
  }
  return { sqlite, env, provider, connect, run: (org = "org") => syncCalendarIncremental(env, org, { fetch: provider }) };
}
function query(input: string | URL | Request, init: RequestInit | undefined, syncToken: string | null = null, pageToken: string | null = null, token = "calendar-test-token") {
  const url = new URL(input instanceof Request ? input.url : String(input));
  assert.equal(url.origin + url.pathname, "https://www.googleapis.com/calendar/v3/calendars/primary/events");
  assert.equal(init?.method ?? "GET", "GET");
  assert.equal(init?.redirect, "manual");
  assert.equal(new Headers(init?.headers).get("authorization"), `Bearer ${token}`);
  assert.ok(init?.signal);
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    singleEvents: "true", showDeleted: "true", maxResults: "250",
    ...(syncToken === null ? {} : { syncToken }), ...(pageToken === null ? {} : { pageToken }),
  });
}

test("incremental Calendar collects all primary pages, then persists a tenant-scoped delta cursor without a moving window", async t => {
  const f = fixture(t);
  await f.connect("org", "calendar-test-token", `${READ_SCOPE} https://www.googleapis.com/auth/calendar.events.owned`);
  const unchanged = event("outside-window", NOW + 120 * DAY);
  const withoutMeet = { ...event("without-meet"), hangoutLink: undefined, attendees: [{ self: true, email: "owner@example.com", responseStatus: "needsAction" }] };
  let page = 0;
  f.provider.mock.mockImplementation(async (input, init) => {
    query(input, init, null, page++ === 0 ? null : "page-2");
    assert.ok(page <= 2);
    return Response.json(page === 1
      ? { items: [unchanged], nextPageToken: "page-2" }
      : { items: [withoutMeet, { ...event("offset"), start: { dateTime: "2031-01-15T06:00:00-08:00" }, end: { dateTime: "2031-01-15T07:00:00-08:00" } }], nextSyncToken: "cursor-1" });
  });
  assert.deepEqual(await f.run(), { fetched: 3, saved: 3 });
  assert.equal(page, 2);
  const before = await listMeetings(f.env, "org");
  assert.equal(before.length, 3);
  assert.equal(before.find(row => row.title === "outside-window")!.startTime, iso(NOW + 120 * DAY));
  assert.equal(before.find(row => row.title === "offset")!.startTime, "2031-01-15T14:00:00.000Z");
  assert.equal(before.find(row => row.title === "without-meet")!.joinable, false);
  assert.equal(before.find(row => row.title === "without-meet")!.meetUrl, null);
  assert.deepEqual((await upcomingMeetings(f.env, "org", 30)).map(row => row.title), ["offset"]);
  f.sqlite.exec("INSERT INTO calendar_settings (organization_id,lookahead_days,reminder_minutes) VALUES ('org',1,0)");
  f.provider.mock.mockImplementation(async (input, init) => {
    query(input, init, "cursor-1");
    return Response.json({ items: [], nextSyncToken: "cursor-2" });
  });
  assert.deepEqual(await f.run(), { fetched: 0, saved: 0 });
  assert.deepEqual(await listMeetings(f.env, "org"), before);
  await f.connect("other");
  f.provider.mock.mockImplementation(async (input, init) => {
    query(input, init);
    return Response.json({ items: [], nextSyncToken: "other-cursor" });
  });
  assert.deepEqual(await f.run("other"), { fetched: 0, saved: 0 });
  assert.equal(f.provider.mock.callCount(), 4);
  assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM meeting_jobs").get()!.n, 0);
});

test("failed pages, missing terminal tokens, failed saves and the page bound cannot advance the committed cursor", async t => {
  for (const failure of ["later-page", "missing-token", "save", "page-bound"] as const) {
    const f = fixture(t); await f.connect();
    f.provider.mock.mockImplementation(async (input, init) => {
      query(input, init);
      return Response.json({ items: [event("seed")], nextSyncToken: "committed" });
    });
    await f.run();
    if (failure === "save") f.sqlite.exec("CREATE TRIGGER reject_calendar_save BEFORE INSERT ON calendar_events WHEN NEW.google_event_id = 'unsaved' BEGIN SELECT RAISE(ABORT, 'simulated event save failure'); END");
    let pages = 0;
    f.provider.mock.mockImplementation(async (input, init) => {
      query(input, init, "committed", pages === 0 ? null : `page-${pages}`);
      pages++;
      if (failure === "later-page") {
        if (pages === 2) throw new Error("simulated Calendar interruption");
        return Response.json({ items: [event("partial")], nextPageToken: "page-1" });
      }
      if (failure === "missing-token") return Response.json({ items: [] });
      if (failure === "save") return Response.json({ items: [event("unsaved")], nextSyncToken: "must-not-commit" });
      assert.ok(pages <= 10, "A sync must stop after ten provider pages");
      return Response.json({ items: [], nextPageToken: `page-${pages}` });
    });
    await assert.rejects(f.run(), failure);
    assert.equal(pages, failure === "later-page" ? 2 : failure === "page-bound" ? 10 : 1, failure);
    if (failure === "save") f.sqlite.exec("DROP TRIGGER reject_calendar_save");
    f.provider.mock.mockImplementation(async (input, init) => {
      query(input, init, "committed");
      return Response.json({ items: [event("recovered")], nextSyncToken: "recovered-cursor" });
    });
    assert.deepEqual(await f.run(), { fetched: 1, saved: 1 }, failure);
    assert.ok((await listMeetings(f.env, "org")).some(row => row.title === "recovered"), failure);
    f.provider.mock.mockImplementation(async (input, init) => {
      query(input, init, "recovered-cursor");
      return Response.json({ items: [], nextSyncToken: "after-recovery" });
    });
    await f.run();
  }
});

test("bootstrap beyond the page bound persists durable progress and resumes without refetching", async t => {
  const f = fixture(t); await f.connect();
  let pages = 0;
  const token = () => ["page-", pages].join("");
  f.provider.mock.mockImplementation(async (input, init) => {
    query(input, init, null, pages === 0 ? null : token());
    pages++;
    return Response.json({ items: [event(["bootstrap-", pages].join(""))], nextPageToken: token() });
  });
  assert.deepEqual(await f.run(), { fetched: 10, saved: 10 });
  assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM calendar_events").get()!.n, 10);
  assert.equal(f.sqlite.prepare("SELECT sync_token FROM calendar_sync_state").get()!.sync_token, null);
  assert.equal(f.sqlite.prepare("SELECT bootstrap_page_token FROM calendar_sync_state").get()!.bootstrap_page_token, "page-10");
  f.provider.mock.mockImplementation(async (input, init) => {
    query(input, init, null, token());
    pages++;
    if (pages > 10) return Response.json({ items: [event("final")], nextSyncToken: "bootstrap-done" });
    return Response.json({ items: [event(["bootstrap-", pages].join(""))], nextPageToken: token() });
  });
  const second = await f.run();
  assert.deepEqual(second, { fetched: 1, saved: 1 });
  assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM calendar_events").get()!.n, 11);
  assert.equal(f.sqlite.prepare("SELECT sync_token FROM calendar_sync_state").get()!.sync_token, "bootstrap-done");
  assert.equal(f.sqlite.prepare("SELECT bootstrap_page_token FROM calendar_sync_state").get()!.bootstrap_page_token, null);
  assert.ok((await listMeetings(f.env, "org")).some(row => row.title === "final"));
});

test("a cancellation that compacts buffered rows cannot skip unsaved bootstrap events", async t => {
  const f = fixture(t); await f.connect();
  let pages = 0;
  f.provider.mock.mockImplementation(async (input, init) => {
    query(input, init, null, pages === 0 ? null : ["sp-", pages].join(""));
    pages++;
    if (pages === 1) return Response.json({ items: [event("splice-a")], nextPageToken: "sp-1" });
    if (pages === 2) return Response.json({ items: [{ ...event("splice-a"), status: "cancelled" }, event("splice-b")], nextPageToken: "sp-2" });
    return Response.json({ items: [], nextSyncToken: "splice-done" });
  });
  assert.deepEqual(await f.run(), { fetched: 3, saved: 2 });
  assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM calendar_events").get()!.n, 2);
  assert.ok((await listMeetings(f.env, "org")).some(row => row.title === "splice-b"));
  assert.equal(f.sqlite.prepare("SELECT status FROM calendar_events WHERE google_event_id = 'splice-a'").get()!.status, "cancelled");
});

test("reconnecting during a checkpointed bootstrap starts a fresh collection on the replacement installation", async t => {
  const f = fixture(t); await f.connect();
  let pages = 0;
  f.provider.mock.mockImplementation(async (input, init) => {
    query(input, init, null, pages === 0 ? null : ["page-", pages].join(""));
    pages++;
    return Response.json({ items: [event(["checkpoint-", pages].join(""))], nextPageToken: ["page-", pages].join("") });
  });
  await f.run();
  assert.notEqual(f.sqlite.prepare("SELECT bootstrap_page_token FROM calendar_sync_state").get()!.bootstrap_page_token, null);
  await f.connect("org", "replacement-token");
  f.provider.mock.mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    assert.deepEqual(Object.fromEntries(url.searchParams), { singleEvents: "true", showDeleted: "true", maxResults: "250" });
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer replacement-token");
    return Response.json({ items: [event("fresh")], nextSyncToken: "fresh-cursor" });
  });
  await f.run();
  assert.equal(f.sqlite.prepare("SELECT sync_token FROM calendar_sync_state").get()!.sync_token, "fresh-cursor");
  assert.equal(f.sqlite.prepare("SELECT bootstrap_page_token FROM calendar_sync_state").get()!.bootstrap_page_token, null);
});

test("an occurrence replacement buffered for the same meeting is still applied after earlier pages persist", async t => {
  const f = fixture(t); await f.connect();
  const original = event("occ-a", NOW + 3600_000);
  const replacement = event("occ-b", NOW + 7200_000);
  const occurrenceOf = (item: ReturnType<typeof event>) => ({ ...item, recurringEventId: "rec-1", originalStartTime: { dateTime: iso(NOW + 3600_000) } });
  let pages = 0;
  f.provider.mock.mockImplementation(async (input, init) => {
    query(input, init, null, pages === 0 ? null : ["occ-", pages].join(""));
    pages++;
    if (pages === 1) return Response.json({ items: [occurrenceOf(original)], nextPageToken: "occ-1" });
    return Response.json({ items: [occurrenceOf(replacement)], nextSyncToken: "occ-done" });
  });
  assert.deepEqual(await f.run(), { fetched: 2, saved: 2 });
  const meeting = await getMeeting(f.env, "org", (await listMeetings(f.env, "org")).find(row => row.title === "occ-b")!.id);
  assert.equal(meeting.startTime, iso(NOW + 7200_000));
  assert.equal(meeting.rescheduled, true);
  const aliases = f.sqlite.prepare("SELECT google_event_id FROM calendar_event_aliases WHERE organization_id = 'org'").all() as Array<{ google_event_id: string }>;
  assert.deepEqual(aliases.map(row => row.google_event_id).sort(), ["occ-a", "occ-b"]);
});

test("410 discards an expired cursor and retries a full collection once, never loops on another 410", async t => {
  const f = fixture(t); await f.connect();
  f.provider.mock.mockImplementation(async () => Response.json({ items: [event("seed")], nextSyncToken: "expired" }));
  await f.run();
  let calls = 0;
  f.provider.mock.mockImplementation(async (input, init) => {
    calls++;
    query(input, init, calls === 1 ? "expired" : null, calls === 3 ? "full-page-2" : null);
    assert.ok(calls <= 3);
    if (calls === 1) return new Response(null, { status: 410 });
    return Response.json(calls === 2
      ? { items: [event("replacement")], nextPageToken: "full-page-2" }
      : { items: [], nextSyncToken: "replacement-cursor" });
  });
  assert.deepEqual(await f.run(), { fetched: 1, saved: 1 });
  assert.equal(calls, 3);
  calls = 0;
  f.provider.mock.mockImplementation(async (input, init) => {
    calls++;
    query(input, init, calls === 1 ? "replacement-cursor" : null);
    assert.ok(calls <= 2, "A second 410 must not start another full retry");
    return new Response(null, { status: 410 });
  });
  await assert.rejects(f.run());
  assert.equal(calls, 2);
  f.provider.mock.mockImplementation(async (input, init) => {
    query(input, init);
    return Response.json({ items: [], nextSyncToken: "fresh" });
  });
  await f.run();
});

test("incremental reschedules preserve meeting identity and sparse old-alias cancellations invalidate capture without resurrecting deletions", async t => {
  const f = fixture(t); await f.connect();
  const occurrence = { ...event("original-id"), recurringEventId: "series", originalStartTime: { dateTime: iso(NOW + 3600_000) }, attendees: [{ email: "bot@example.com", responseStatus: "accepted" }] };
  f.provider.mock.mockImplementation(async () => Response.json({ items: [occurrence, event("deleted"), event("unchanged")], nextSyncToken: "life-1" }));
  await f.run();
  const original = (await listMeetings(f.env, "org")).find(row => row.title === "original-id")!;
  const deleted = (await listMeetings(f.env, "org")).find(row => row.title === "deleted")!;
  f.sqlite.prepare("INSERT INTO meeting_settings (organization_id,meeting_id,language) VALUES ('org',?,'French')").run(original.id);
  f.sqlite.prepare("INSERT INTO deleted_meetings (organization_id,meeting_id,requested_at) VALUES ('org',?,?)").run(deleted.id, NOW);
  f.sqlite.prepare("DELETE FROM calendar_events WHERE organization_id = 'org' AND id = ?").run(deleted.id);
  f.sqlite.exec("INSERT INTO capture_policies (organization_id,enabled,bot_email,consent_acknowledged) VALUES ('org',1,'bot@example.com',1)");
  f.sqlite.prepare("UPDATE calendar_events SET capture_enabled = 1, capture_revision = 1 WHERE organization_id = 'org' AND id = ?").run(original.id);
  f.sqlite.prepare(`INSERT INTO capture_schedules (id,organization_id,meeting_id,revision,policy_revision,connection_version,event_start,meet_url,due_at,status,generation,created_at)
    SELECT 'schedule','org',id,1,1,connection_version,start_time,meet_url,?,'queued',1,? FROM calendar_events WHERE organization_id = 'org' AND id = ?`).run(NOW, NOW, original.id);
  assert.equal(f.sqlite.prepare("SELECT status FROM capture_schedules").get()!.status, "queued");
  f.provider.mock.mockImplementation(async (input, init) => {
    query(input, init, "life-1");
    return Response.json({ items: [{ ...occurrence, id: "replacement-id", start: { dateTime: iso(NOW + DAY) }, end: { dateTime: iso(NOW + DAY + 3600_000) }, hangoutLink: undefined }, event("deleted")], nextSyncToken: "life-2" });
  });
  await f.run();
  const moved = await getMeeting(f.env, "org", original.id);
  assert.equal(moved.startTime, iso(NOW + DAY));
  assert.equal(moved.rescheduled, true); assert.equal(moved.joinable, false); assert.equal(moved.meetUrl, null);
  assert.equal(f.sqlite.prepare("SELECT language FROM meeting_settings WHERE meeting_id = ?").get(original.id)!.language, "French");
  assert.equal(f.sqlite.prepare("SELECT status FROM capture_schedules").get()!.status, "invalidated");
  await assert.rejects(getMeeting(f.env, "org", deleted.id), /not found/i);
  assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM calendar_events WHERE organization_id = 'org' AND id = ?").get(deleted.id)!.n, 0);
  f.provider.mock.mockImplementation(async (input, init) => {
    query(input, init, "life-2");
    return Response.json({ items: [{ id: "original-id", status: "cancelled" }, { id: "unknown-deleted-id", status: "cancelled" }], nextSyncToken: "life-3" });
  });
  assert.deepEqual(await f.run(), { fetched: 2, saved: 0 });
  const cancelled = await getMeeting(f.env, "org", original.id);
  assert.equal(cancelled.calendarStatus, "cancelled"); assert.equal(cancelled.lifecycleStatus, "cancelled"); assert.equal(cancelled.joinable, false);
  assert.equal(cancelled.title, moved.title); assert.equal(cancelled.startTime, moved.startTime);
  const history = await listMeetings(f.env, "org");
  assert.equal(history.length, 2);
  assert.equal(history.filter(row => row.id === original.id).length, 1);
  assert.equal(history.find(row => row.title === "unchanged")!.calendarStatus, "confirmed");
});

test("exclusive incremental claims and connection-version fencing prevent stale events or cursors crossing installations", async t => {
  const f = fixture(t); await f.connect();
  let release!: () => void; const held = new Promise<void>(resolve => { release = resolve; });
  let enter!: () => void; const started = new Promise<void>(resolve => { enter = resolve; });
  f.provider.mock.mockImplementation(async (input, init) => {
    query(input, init); enter(); await held;
    return Response.json({ items: [event("first")], nextSyncToken: "old-installation" });
  });
  const first = f.run();
  try {
    await Promise.race([started, first.then(() => { assert.fail("The provider read must remain held"); })]);
    await assert.rejects(f.run(), error => error instanceof Error && "status" in error && error.status === 409);
    assert.equal(f.provider.mock.callCount(), 1);
  } finally { release(); await first.catch(() => {}); }
  assert.deepEqual(await first, { fetched: 1, saved: 1 });
  const before = await listMeetings(f.env, "org");
  f.provider.mock.mockImplementation(async (input, init) => {
    query(input, init, "old-installation");
    await f.connect("org", "replacement-token");
    return Response.json({ items: [event("stale")], nextSyncToken: "stale-cursor" });
  });
  await assert.rejects(f.run(), error => error instanceof Error && "status" in error && error.status === 409);
  assert.deepEqual(await listMeetings(f.env, "org"), before);
  f.provider.mock.mockImplementation(async (input, init) => {
    query(input, init, null, null, "replacement-token");
    return Response.json({ items: [event("new-installation")], nextSyncToken: "new-cursor" });
  });
  assert.deepEqual(await f.run(), { fetched: 1, saved: 1 });
  const reconnected = await listMeetings(f.env, "org");
  f.provider.mock.mockImplementation(async (input, init) => {
    query(input, init, "new-cursor", null, "replacement-token");
    f.sqlite.exec("DELETE FROM oauth_connections WHERE organization_id = 'org' AND provider = 'google'");
    return Response.json({ items: [event("after-disconnect")], nextSyncToken: "disconnected-cursor" });
  });
  await assert.rejects(f.run(), error => error instanceof Error && "status" in error && error.status === 409);
  assert.deepEqual(await listMeetings(f.env, "org"), reconnected);
  const calls = f.provider.mock.callCount();
  await assert.rejects(f.run(), /connect google first/i);
  assert.equal(f.provider.mock.callCount(), calls);
  await f.connect();
  f.provider.mock.mockImplementation(async (input, init) => {
    query(input, init);
    return Response.json({ items: [], nextSyncToken: "reconnected-cursor" });
  });
  await f.run();
});
