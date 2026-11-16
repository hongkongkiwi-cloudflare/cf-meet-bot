import assert from "node:assert/strict";
import test from "node:test";
import type { TestContext } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { accessToken, saveTokens } from "../src/auth.ts";
import { CALENDAR_RSVP_SCOPE, reconcileInvitation } from "../src/calendar-lifecycle.ts";
import { syncCalendar, getMeeting, listMeetings } from "../src/meetings.ts";
import worker from "../src/index.ts";
import { hash } from "../src/runtime.ts";
import type { Database, Env, Statement } from "../src/runtime.ts";

const NOW = Date.parse("2031-01-15T12:00:00Z");
function invitation(id = "event-1", etag = '"v1"') {
  return { id, etag, status: "confirmed", start: { dateTime: "2031-01-15T13:00:00Z" }, end: { dateTime: "2031-01-15T14:00:00Z" },
    attendees: [{ email: "other@example.com", responseStatus: "accepted" }, { email: "actual@example.com", self: true, responseStatus: "needsAction" }] };
}
function fixture(t: TestContext) {
  t.mock.timers.reset();
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const sqlite = new DatabaseSync(":memory:");
  t.after(() => sqlite.close());
  const migrations = new URL("../../pipeline/migrations/", import.meta.url);
  for (const name of readdirSync(migrations).filter(n => n.endsWith(".sql")).sort()) sqlite.exec(readFileSync(new URL(name, migrations), "utf8"));
  class Query implements Statement {
    sql: string; values: unknown[] = [];
    constructor(sql: string) { this.sql = sql; }
    bind(...values: unknown[]) { this.values = values; return this; }
    first<T>() { return Promise.resolve((sqlite.prepare(this.sql).get(...this.values as never[]) ?? null) as T | null); }
    all<T>() { return Promise.resolve({ results: sqlite.prepare(this.sql).all(...this.values as never[]) as T[] }); }
    run() { return Promise.resolve({ meta: { changes: Number(sqlite.prepare(this.sql).run(...this.values as never[]).changes) } }); }
  }
  const db: Database = { prepare: sql => new Query(sql), async batch(queries) {
    sqlite.exec("BEGIN");
    try { const result = []; for (const query of queries) result.push(await query.run()); sqlite.exec("COMMIT"); return result; }
    catch (error) { sqlite.exec("ROLLBACK"); throw error; }
  } };
  sqlite.exec("INSERT INTO users VALUES ('u','sub','owner@example.com',1); INSERT INTO organizations VALUES ('org','Workspace','u'); INSERT INTO memberships VALUES ('org','u','owner'); INSERT INTO organizations VALUES ('other','Other',NULL)");
  const env: Env = { JOBS: db, ARTIFACTS: { async get() { assert.fail("No artifact access"); } }, APP_ORIGIN: "https://app.example.com", GOOGLE_CLIENT_ID: "client", GOOGLE_CLIENT_SECRET: "secret", LINEAR_CLIENT_ID: "linear", LINEAR_CLIENT_SECRET: "secret", TOKEN_ENCRYPTION_KEY: btoa("k".repeat(32)) };
  const provider = t.mock.fn<typeof fetch>(async () => { assert.fail("Unexpected calendar request"); });
  t.mock.method(globalThis, "fetch", async () => { assert.fail("Unexpected global provider request"); });
  async function connect(scope = CALENDAR_RSVP_SCOPE) { await saveTokens(env, "org", "google", { access_token: "private-token", expires_at: NOW + 3600_000, scope }); }
  function enable() { sqlite.exec("INSERT INTO rsvp_settings (organization_id, enabled, version, owner_user_id, updated_at) VALUES ('org',1,'policy-1','u',1) ON CONFLICT (organization_id) DO UPDATE SET enabled = 1"); }
  function rows() { return sqlite.prepare("SELECT * FROM rsvp_operations ORDER BY created_at, rowid").all(); }
  return { sqlite, env, provider, connect, enable, rows, run: (id = "event-1") => reconcileInvitation(env, "org", id, { fetch: provider }) };
}

test("RSVP is off without owner opt-in, independent of capture policy or other tenants", async t => {
  const f = fixture(t); await f.connect();
  f.sqlite.exec("INSERT INTO capture_policies (organization_id,enabled,bot_email,consent_acknowledged) VALUES ('org',1,'bot@example.com',1)");
  assert.deepEqual(await f.run(), { status: "skipped" });
  f.enable(); f.sqlite.exec("UPDATE memberships SET role = 'admin'");
  assert.deepEqual(await f.run(), { status: "skipped" });
  assert.equal(f.provider.mock.callCount(), 0);
  assert.equal(f.rows().length, 0);
});

test("fresh primary GET precedes exact self-only conditional PATCH without a Meet link", async t => {
  const f = fixture(t); f.enable(); await f.connect();
  const id = "custom_id-1@example.com/part?query#fragment";
  f.provider.mock.mockImplementation(async (input, init) => {
    const url = `https://www.googleapis.com/calendar/v3/calendars/primary/events/${encodeURIComponent(id)}`;
    assert.equal(init?.redirect, "manual");
    assert.ok(init?.signal);
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer private-token");
    if (init?.method === "GET") { assert.equal(String(input), url); return Response.json(invitation(id)); }
    assert.equal(String(input), `${url}?sendUpdates=all`);
    assert.equal(init?.method, "PATCH");
    assert.equal(new Headers(init?.headers).get("if-match"), '"v1"');
    assert.deepEqual(JSON.parse(String(init?.body)), { attendeesOmitted: true, attendees: [{ email: "actual@example.com", responseStatus: "accepted" }] });
    return Response.json({ ...invitation(id), attendees: [{ self: true, email: "actual@example.com", responseStatus: "accepted" }] });
  });
  assert.deepEqual(await f.run(id), { status: "accepted" });
  assert.equal(f.provider.mock.callCount(), 2);
  const ledger = f.rows(); assert.equal(ledger.length, 1); assert.equal(ledger[0].status, "accepted");
  assert.equal(ledger[0].self_response, "accepted"); assert.equal(ledger[0].etag, '"v1"');
  assert.ok(!JSON.stringify(ledger).includes("private-token")); assert.ok(!JSON.stringify(ledger).includes("actual@example.com"));
});

test("readonly tokens require reconsent and ineligible invitations never write", async t => {
  const f = fixture(t); f.enable(); await f.connect("https://www.googleapis.com/auth/calendar.events.readonly");
  f.provider.mock.mockImplementation(async () => Response.json(invitation()));
  assert.deepEqual(await f.run(), { status: "reconnect" });
  assert.equal(f.rows()[0].status, "reconnect");
  await f.connect();
  const values = [
    { id: "cancelled", status: "cancelled" },
    { ...invitation("accepted"), attendees: [{ self: true, email: "actual@example.com", responseStatus: "accepted" }] },
    { ...invitation("declined"), attendees: [{ self: true, email: "actual@example.com", responseStatus: "declined" }] },
    { ...invitation("no-self"), attendees: [{ email: "bot@example.com", responseStatus: "needsAction" }] },
    { ...invitation("truncated"), attendeesOmitted: true },
    { ...invitation("expired"), start: { dateTime: "2031-01-14T13:00:00Z" }, end: { dateTime: "2031-01-14T14:00:00Z" } },
  ];
  for (const value of values) {
    f.provider.mock.mockImplementation(async (_input, init) => { assert.equal(init?.method, "GET"); return Response.json(value); });
    assert.deepEqual(await f.run(value.id), { status: "skipped" });
  }
  assert.equal(f.provider.mock.callCount(), 7);
});

test("412 refetches once and retries only the current eligible etag", async t => {
  const f = fixture(t); f.enable(); await f.connect(); let gets = 0, patches = 0;
  f.provider.mock.mockImplementation(async (_input, init) => {
    if (init?.method === "GET") return Response.json(invitation("event-1", ++gets === 1 ? '"v1"' : '"v2"'));
    patches++; assert.equal(new Headers(init?.headers).get("if-match"), patches === 1 ? '"v1"' : '"v2"');
    return patches === 1 ? new Response(null, { status: 412 }) : Response.json({ ...invitation("event-1", '"v3"'), attendees: [{ self: true, email: "actual@example.com", responseStatus: "accepted" }] });
  });
  assert.deepEqual(await f.run(), { status: "accepted" }); assert.equal(gets, 2); assert.equal(patches, 2);
  assert.deepEqual(f.rows().map(r => r.status), ["skipped", "accepted"]);
});

test("412 rechecks cancellation, policy version and connection replacement", async t => {
  for (const changed of ["cancelled", "policy", "connection"]) {
    const f = fixture(t); f.enable(); await f.connect(); let patches = 0;
    f.provider.mock.mockImplementation(async (_input, init) => {
      if (init?.method === "GET") return Response.json(patches ? { id: "event-1", status: "cancelled" } : invitation());
      patches++;
      if (changed === "policy") f.sqlite.exec("UPDATE rsvp_settings SET version = 'policy-2'");
      if (changed === "connection") await f.connect();
      return new Response(null, { status: 412 });
    });
    assert.deepEqual(await f.run(), { status: "skipped" }, changed); assert.equal(patches, 1);
  }
});

test("local before-PATCH CAS prevents writes after opt-out, owner demotion or disconnect during GET", async t => {
  for (const change of ["UPDATE rsvp_settings SET enabled = 0", "UPDATE memberships SET role = 'member'", "DELETE FROM oauth_connections"]) {
    const f = fixture(t); f.enable(); await f.connect();
    f.provider.mock.mockImplementation(async (_input, init) => {
      assert.equal(init?.method, "GET"); f.sqlite.exec(change); return Response.json(invitation());
    });
    assert.deepEqual(await f.run(), { status: "skipped" }); assert.equal(f.provider.mock.callCount(), 1);
  }
});

test("concurrent reconcilers share one event claim even if fresh GETs see different etags", async t => {
  const f = fixture(t); f.enable(); await f.connect(); let patches = 0, gets = 0;
  let release!: () => void; const held = new Promise<void>(resolve => { release = resolve; });
  let entered!: () => void; const started = new Promise<void>(resolve => { entered = resolve; });
  f.provider.mock.mockImplementation(async (_input, init) => {
    if (init?.method === "GET") return Response.json(invitation("event-1", `"v${++gets}"`));
    patches++; entered(); await held; return Response.json({ ...invitation(), attendees: [{ self: true, email: "actual@example.com", responseStatus: "accepted" }] });
  });
  const first = f.run(); await started;
  assert.deepEqual(await f.run(), { status: "skipped" }); release();
  assert.deepEqual(await first, { status: "accepted" }); assert.equal(patches, 1);
});

test("ambiguous write is marked unknown and next sync reconciles via GET without replay", async t => {
  for (const accepted of [true, false]) {
    const f = fixture(t); f.enable(); await f.connect(); let patches = 0;
    f.provider.mock.mockImplementation(async (_input, init) => {
      if (init?.method === "GET") return Response.json(invitation());
      patches++; throw new Error("private-token provider details");
    });
    assert.deepEqual(await f.run(), { status: "unknown" }); assert.equal(f.rows()[0].status, "unknown");
    f.provider.mock.mockImplementation(async (_input, init) => {
      assert.equal(init?.method, "GET");
      return Response.json({ ...invitation(), attendees: [{ self: true, email: "actual@example.com", responseStatus: accepted ? "accepted" : "needsAction" }] });
    });
    assert.deepEqual(await f.run(), { status: accepted ? "accepted" : "skipped" });
    assert.equal(patches, 1);
    assert.deepEqual(await f.run(), { status: "skipped" });
  }
});

test("a successful PATCH transport without a verified accepted Event remains unknown", async t => {
  const f = fixture(t); f.enable(); await f.connect();
  f.provider.mock.mockImplementation(async (_input, init) => Response.json(invitation()));
  assert.deepEqual(await f.run(), { status: "unknown" });
  assert.equal(f.rows()[0].status, "unknown"); assert.equal(f.provider.mock.callCount(), 2);
});

test("definitive rate rejection retries only after cooldown and a new fresh read", async t => {
  const f = fixture(t); f.enable(); await f.connect(); let patches = 0;
  f.provider.mock.mockImplementation(async (_input, init) => {
    if (init?.method === "GET") return Response.json(invitation());
    patches++;
    return patches === 1 ? new Response(null, { status: 429 }) : Response.json({ ...invitation(), attendees: [{ self: true, email: "actual@example.com", responseStatus: "accepted" }] });
  });
  assert.deepEqual(await f.run(), { status: "failed" });
  assert.deepEqual(await f.run(), { status: "skipped" }); assert.equal(patches, 1);
  t.mock.timers.tick(60_001);
  assert.deepEqual(await f.run(), { status: "accepted" }); assert.equal(patches, 2);
});

test("sparse cancellation updates an existing event and invalidates queued capture before parsing times", async t => {
  const f = fixture(t); await f.connect();
  f.sqlite.exec(`INSERT INTO calendar_events (organization_id,id,google_event_id,title,start_time,end_time,status,synced_at) VALUES
    ('org','local','event-1','Title','2031-01-15T13:00:00Z','2031-01-15T14:00:00Z','confirmed',1);
    INSERT INTO capture_schedules (id,organization_id,meeting_id,revision,policy_revision,connection_version,event_start,meet_url,due_at,status,generation,created_at)
    VALUES ('s','org','local',1,1,'old','2031-01-15T13:00:00Z','https://meet.google.com/abc-defg-hij',1,'queued',1,1)`);
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    assert.equal(new URL(String(input)).searchParams.get("showDeleted"), "true");
    return Response.json({ items: [{ id: "event-1", status: "cancelled" }] });
  });
  assert.deepEqual(await syncCalendar(f.env, "org"), { fetched: 1, saved: 0 });
  assert.equal(f.sqlite.prepare("SELECT status FROM calendar_events WHERE id = 'local'").get()!.status, "cancelled");
  assert.equal(f.sqlite.prepare("SELECT status FROM capture_schedules").get()!.status, "invalidated");
});

test("rescheduled recurring instances retain local identity and historical provider aliases", async t => {
  const f = fixture(t); await f.connect();
  let id = "original-id";
  t.mock.method(globalThis, "fetch", async () => Response.json({ items: [{ ...invitation(id), attendees: [], recurringEventId: "series", originalStartTime: { dateTime: "2031-01-15T13:00:00Z" },
    start: { dateTime: id === "original-id" ? "2031-01-15T13:00:00Z" : "2031-01-16T13:00:00Z" }, end: { dateTime: id === "original-id" ? "2031-01-15T14:00:00Z" : "2031-01-16T14:00:00Z" } }] }));
  await syncCalendar(f.env, "org");
  const before = f.sqlite.prepare("SELECT id, occurrence_key FROM calendar_events").get()!;
  id = "replacement-id"; await syncCalendar(f.env, "org");
  const after = f.sqlite.prepare("SELECT id, occurrence_key, google_event_id, meet_url FROM calendar_events").get()!;
  assert.equal(after.id, before.id); assert.equal(after.occurrence_key, before.occurrence_key); assert.equal(after.google_event_id, id); assert.equal(after.meet_url, null);
  assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM calendar_event_aliases").get()!.n, 2);
  t.mock.method(globalThis, "fetch", async () => Response.json({ items: [{ id: "original-id", status: "cancelled" }] }));
  await syncCalendar(f.env, "org");
  assert.equal(f.sqlite.prepare("SELECT status FROM calendar_events").get()!.status, "cancelled");
});

test("meeting metadata preserves processing status while exposing cancelled and rescheduled calendar state", async t => {
  const f = fixture(t); await f.connect();
  f.sqlite.exec(`INSERT INTO calendar_events (organization_id,id,google_event_id,title,start_time,end_time,meet_url,status,lifecycle_status,synced_at)
    VALUES ('org','local','event-1','Title','2031-01-15T13:00:00Z','2031-01-15T14:00:00Z','https://meet.google.com/abc-defg-hij','cancelled','cancelled',1);
    INSERT INTO meeting_heads VALUES ('org','local',1,0);
    INSERT INTO meeting_jobs (organization_id,meeting_id,generation,state,audio_key,transcript_key,summary_key)
    VALUES ('org','local',1,'ready','audio','transcript','summary')`);
  const cancelled = await getMeeting(f.env, "org", "local");
  assert.equal(cancelled.status, "ready"); assert.equal(cancelled.calendarStatus, "cancelled"); assert.equal(cancelled.lifecycleStatus, "cancelled"); assert.equal(cancelled.joinable, false);
  t.mock.method(globalThis, "fetch", async () => Response.json({ items: [{ ...invitation(), attendees: [], start: { dateTime: "2031-01-16T13:00:00Z" }, end: { dateTime: "2031-01-16T14:00:00Z" } }] }));
  await syncCalendar(f.env, "org");
  const moved = await getMeeting(f.env, "org", "local");
  assert.equal(moved.rescheduled, true); assert.equal(moved.calendarStatus, "confirmed"); assert.equal(moved.joinable, false);
  assert.equal((await listMeetings(f.env, "org"))[0].rescheduled, true);
});

test("RSVP settings require owner opt-in, real write grant and CSRF; OAuth persists minimal reconsent purpose", async t => {
  const f = fixture(t); await f.connect("https://www.googleapis.com/auth/calendar.events.readonly");
  const token = "s".repeat(43);
  await f.env.JOBS.prepare("INSERT INTO sessions VALUES (?, 'u', 'org', 'csrf', ?)").bind(await hash(token), NOW + 3600_000).run();
  const headers = { cookie: `__Host-session=${token}`, origin: f.env.APP_ORIGIN, "x-csrf-token": "csrf", "content-type": "application/json" };
  const put = (h: HeadersInit = headers) => worker.fetch(new Request(`${f.env.APP_ORIGIN}/api/calendar/rsvp`, { method: "PUT", headers: h, body: JSON.stringify({ enabled: true }) }), f.env);
  assert.equal((await put({ ...headers, "x-csrf-token": "bad" })).status, 403);
  assert.equal((await put()).status, 409);
  await f.connect(); f.sqlite.exec("UPDATE memberships SET role = 'admin'"); assert.equal((await put()).status, 403);
  f.sqlite.exec("UPDATE memberships SET role = 'owner'");
  assert.equal((await put()).status, 200);
  const read = await worker.fetch(new Request(`${f.env.APP_ORIGIN}/api/calendar/rsvp`, { headers }), f.env);
  const settings = await read.json() as { enabled: boolean; writePermissionGranted: boolean; version: string };
  assert.equal(settings.enabled, true); assert.equal(settings.writePermissionGranted, true); assert.equal(typeof settings.version, "string");
  const start = await worker.fetch(new Request(`${f.env.APP_ORIGIN}/auth/google/start?purpose=calendar_rsvp`, { headers }), f.env);
  assert.equal(start.status, 302);
  const destination = new URL(start.headers.get("location")!);
  assert.equal(destination.searchParams.get("scope"), `openid email https://www.googleapis.com/auth/calendar.events.readonly ${CALENDAR_RSVP_SCOPE}`);
  assert.equal(destination.searchParams.get("prompt"), "consent");
  assert.equal(f.sqlite.prepare("SELECT purpose FROM oauth_states").get()!.purpose, "calendar_rsvp");
  assert.equal(f.provider.mock.callCount(), 0);
});

test("malformed floating event timing isolates the event and still reconciles a valid invitation", async t => {
  const f = fixture(t); f.enable(); await f.connect();
  f.sqlite.exec(`INSERT INTO calendar_events (organization_id,id,google_event_id,title,start_time,end_time,meet_url,status,synced_at,capture_enabled)
    VALUES ('org','bad','bad','Old','2031-01-15T13:00:00Z','2031-01-15T14:00:00Z','https://meet.google.com/abc-defg-hij','confirmed',1,1)`);
  let patches = 0;
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    if (new URL(String(input)).pathname.endsWith("/events")) return Response.json({ items: [
      { ...invitation("bad"), start: { dateTime: "2031-01-15T13:00:00" } }, invitation(),
    ] });
    if (init?.method === "GET") return Response.json(invitation());
    patches++; return Response.json({ ...invitation(), attendees: [{ self: true, email: "actual@example.com", responseStatus: "accepted" }] });
  });
  assert.deepEqual(await syncCalendar(f.env, "org"), { fetched: 2, saved: 1 });
  const invalid = f.sqlite.prepare("SELECT status, lifecycle_status, capture_enabled FROM calendar_events WHERE id = 'bad'").get()!;
  assert.equal(invalid.status, "invalid_event"); assert.equal(invalid.lifecycle_status, "invalid_event"); assert.equal(invalid.capture_enabled, 0);
  assert.equal(patches, 1);
});

test("definitive OAuth rate rejection releases only its own claim after cooldown; network outcomes remain blocked", async t => {
  const f = fixture(t);
  const expired = { access_token: "expired", refresh_token: "refresh-private", expires_at: NOW - 1, scope: CALENDAR_RSVP_SCOPE };
  await saveTokens(f.env, "org", "google", expired);
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls++; return calls === 1 ? new Response(null, { status: 429 }) : Response.json({ access_token: "fresh", expires_in: 3600, scope: CALENDAR_RSVP_SCOPE });
  });
  await assert.rejects(accessToken(f.env, "org", "google"), /rate limited/);
  assert.equal(f.sqlite.prepare("SELECT refresh_claim FROM oauth_connections").get()!.refresh_claim, null);
  await assert.rejects(accessToken(f.env, "org", "google"), /rate limited/); assert.equal(calls, 1);
  t.mock.timers.tick(60_001); assert.equal(await accessToken(f.env, "org", "google"), "fresh");
  await saveTokens(f.env, "org", "google", expired);
  t.mock.method(globalThis, "fetch", async () => { throw new Error("private provider failure"); });
  await assert.rejects(accessToken(f.env, "org", "google"), /provider unavailable/);
  assert.equal(typeof f.sqlite.prepare("SELECT refresh_claim FROM oauth_connections").get()!.refresh_claim, "string");
  t.mock.timers.tick(60_001); await assert.rejects(accessToken(f.env, "org", "google"), /outcome is unknown/);
});

test("bounded malformed or unauthorized provider reads never cause writes or disclose provider details", async t => {
  const f = fixture(t); f.enable(); await f.connect();
  for (const [response, status] of [
    [new Response("private-token upstream details", { status: 401 }), "reconnect"],
    [new Response("x".repeat(256 * 1024 + 1)), "failed"],
    [Response.json({ ...invitation(), id: "wrong-id" }), "failed"],
  ] as const) {
    f.provider.mock.mockImplementation(async (_input, init) => { assert.equal(init?.method, "GET"); return response; });
    assert.deepEqual(await f.run(), { status });
  }
  for (const id of ["", "x".repeat(1025), "bad\r\nid", ".", ".."]) await assert.rejects(f.run(id), /Invalid calendar event ID/);
  assert.equal(f.provider.mock.callCount(), 3);
});
