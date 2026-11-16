import assert from "node:assert/strict";
import test from "node:test";
import type { TestContext } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import worker from "../src/index.ts";
import { saveTokens } from "../src/auth.ts";
import { listMeetings, syncCalendar } from "../src/meetings.ts";
import type { Meeting } from "../src/meetings.ts";
import { hash } from "../src/runtime.ts";
import type { Database, Env, Statement } from "../src/runtime.ts";
import { DEFAULT_SETTINGS } from "../src/security.ts";

const NOW = Date.parse("2031-01-15T12:00:00.000Z");
const DAY = 86400_000;
const MEET = "https://meet.google.com/abc-defg-hij";
const iso = (milliseconds: number) => new Date(milliseconds).toISOString();
type Upcoming = { meetings: Meeting[]; lookaheadDays: number; reminderMinutes: number };

function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const provider = t.mock.method(globalThis, "fetch", (async () => { assert.fail("Unexpected provider request"); }) as typeof fetch);
  const sqlite = new DatabaseSync(":memory:");
  t.after(() => sqlite.close());
  const migrations = new URL("../../pipeline/migrations/", import.meta.url);
  for (const name of readdirSync(migrations).filter(name => name.endsWith(".sql")).sort()) {
    sqlite.exec(readFileSync(new URL(name, migrations), "utf8"));
  }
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
  sqlite.exec("INSERT INTO users VALUES ('u','google-sub','person@example.com',1); INSERT INTO organizations VALUES ('org','Personal','u'); INSERT INTO memberships VALUES ('org','u','owner'); INSERT INTO organizations VALUES ('other','Other',NULL); INSERT INTO memberships VALUES ('other','u','owner')");
  const env: Env = { JOBS: db, ARTIFACTS: { async get() { assert.fail("Calendar detection must not read recording artifacts"); } }, APP_ORIGIN: "https://app.example.com", GOOGLE_CLIENT_ID: "google-client", GOOGLE_CLIENT_SECRET: "google-secret", LINEAR_CLIENT_ID: "linear-client", LINEAR_CLIENT_SECRET: "linear-secret", TOKEN_ENCRYPTION_KEY: btoa("k".repeat(32)) };
  return { sqlite, env, provider };
}
type Fixture = ReturnType<typeof fixture>;
async function signed(f: Fixture) {
  const token = "s".repeat(43);
  await f.env.JOBS.prepare("INSERT INTO sessions VALUES (?, 'u', 'org', 'csrf', ?)").bind(await hash(token), NOW + DAY).run();
  return { cookie: `__Host-session=${token}`, origin: f.env.APP_ORIGIN, "x-csrf-token": "csrf", "content-type": "application/json" };
}
async function connect(f: Fixture, org = "org", provider = "google") {
  await saveTokens(f.env, org, provider, { access_token: "test-calendar-token", expires_at: NOW + DAY, scope: "https://www.googleapis.com/auth/calendar.events.readonly" });
}
function event(f: Fixture, id: string, start = iso(NOW + 60_000), end = iso(NOW + 3600_000), meetUrl: string | null = MEET, status = "confirmed", org = "org") {
  f.sqlite.prepare("INSERT INTO calendar_events (organization_id,id,google_event_id,title,start_time,end_time,meet_url,status,synced_at) VALUES (?,?,?,?,?,?,?,?,?)")
    .run(org, id, id, id, start, end, meetUrl, status, NOW - 1);
}
function request(f: Fixture, path: string, headers: HeadersInit = {}, method = "GET", value?: unknown) {
  return worker.fetch(new Request(`${f.env.APP_ORIGIN}${path}`, { method, headers, ...(value === undefined ? {} : { body: JSON.stringify(value) }) }), f.env);
}
async function upcoming(f: Fixture, headers: HeadersInit, query = ""): Promise<Upcoming> {
  const response = await request(f, `/api/calendar/upcoming${query}`, headers);
  assert.equal(response.status, 200, `upcoming response: ${await response.clone().text()}`);
  return await response.json() as Upcoming;
}
async function configure(f: Fixture, headers: HeadersInit, lookaheadDays: number, reminderMinutes: number) {
  const response = await request(f, "/api/calendar/settings", headers, "POST", { lookaheadDays, reminderMinutes });
  assert.equal(response.status, 200, `calendar settings response: ${await response.clone().text()}`);
}
function noCapture(f: Fixture) {
  assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM meeting_heads").get()!.n, 0);
  assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM meeting_jobs").get()!.n, 0);
}

test("calendar routes require a live membership and settings writes require CSRF and same-origin requests", async t => {
  const f = fixture(t);
  assert.equal((await request(f, "/api/calendar/upcoming")).status, 401);
  assert.equal((await request(f, "/api/calendar/settings", {}, "POST", { lookaheadDays: 7, reminderMinutes: 5 })).status, 401);
  const headers = await signed(f);
  for (const invalid of [
    { cookie: headers.cookie, "content-type": "application/json" },
    { ...headers, origin: "https://untrusted.example" },
    { ...headers, "x-csrf-token": "wrong" },
  ]) assert.equal((await request(f, "/api/calendar/settings", invalid, "POST", { lookaheadDays: 7, reminderMinutes: 5 })).status, 403);
  f.sqlite.exec("DELETE FROM memberships WHERE organization_id = 'org' AND user_id = 'u'");
  assert.equal((await request(f, "/api/calendar/upcoming", headers)).status, 401);
  assert.equal((await request(f, "/api/calendar/settings", headers, "POST", { lookaheadDays: 7, reminderMinutes: 5 })).status, 401);
  assert.equal(f.provider.mock.callCount(), 0);
});

test("upcoming is readable by every workspace role, tenant-scoped, and hidden without a Google calendar connection", async t => {
  const f = fixture(t); const headers = await signed(f);
  event(f, "local"); event(f, "private-other", undefined, undefined, MEET, "confirmed", "other");
  await connect(f, "other"); await connect(f, "org", "google_drive");
  assert.deepEqual(await upcoming(f, { cookie: headers.cookie }), { meetings: [], lookaheadDays: 30, reminderMinutes: 10 });
  await connect(f);
  for (const role of ["owner", "admin", "member"]) {
    f.sqlite.prepare("UPDATE memberships SET role = ? WHERE organization_id = 'org' AND user_id = 'u'").run(role);
    const value = await upcoming(f, { cookie: headers.cookie }, "?organizationId=other");
    assert.deepEqual(value, { meetings: [{ id: "local", title: "local", startTime: iso(NOW + 60_000), endTime: iso(NOW + 3600_000), meetUrl: MEET, status: "confirmed", generation: 1 }], lookaheadDays: 30, reminderMinutes: 10 }, role);
  }
  f.sqlite.exec("UPDATE memberships SET role = 'owner' WHERE organization_id = 'org'");
  assert.equal((await request(f, "/api/connections/google/disconnect", headers, "POST")).status, 200);
  assert.deepEqual((await upcoming(f, headers)).meetings, []);
  assert.deepEqual((await listMeetings(f.env, "org")).map(meeting => meeting.id), ["local"]);
  assert.equal(f.provider.mock.callCount(), 0);
  noCapture(f);
});

test("calendar settings accept inclusive boundaries for owner and admin but reject a demoted member", async t => {
  const f = fixture(t); const headers = await signed(f);
  for (const role of ["owner", "admin"]) {
    f.sqlite.prepare("UPDATE memberships SET role = ? WHERE organization_id = 'org'").run(role);
    for (const [lookaheadDays, reminderMinutes] of [[1, 0], [90, 60]]) {
      await configure(f, headers, lookaheadDays, reminderMinutes);
      assert.deepEqual(await upcoming(f, headers), { meetings: [], lookaheadDays, reminderMinutes });
    }
  }
  f.sqlite.exec("UPDATE memberships SET role = 'member' WHERE organization_id = 'org'");
  assert.equal((await request(f, "/api/calendar/settings", headers, "POST", { lookaheadDays: 7, reminderMinutes: 5 })).status, 403);
  assert.deepEqual(await upcoming(f, { cookie: headers.cookie }), { meetings: [], lookaheadDays: 90, reminderMinutes: 60 });
  assert.equal(f.provider.mock.callCount(), 0);
});

test("calendar settings reject out-of-range and noninteger values without changing saved preferences", async t => {
  const f = fixture(t); const headers = await signed(f);
  await configure(f, headers, 7, 5);
  const valid = { lookaheadDays: 7, reminderMinutes: 5 };
  for (const [field, values] of [
    ["lookaheadDays", [0, -1, 91, 1.5, "7", null, true]],
    ["reminderMinutes", [-1, 61, 0.5, "5", null, false]],
  ] as const) {
    for (const value of values) {
      const invalid = { ...valid, [field]: value };
      assert.equal((await request(f, "/api/calendar/settings", headers, "POST", invalid)).status, 400, JSON.stringify(invalid));
      assert.deepEqual(await upcoming(f, headers), { meetings: [], ...valid });
    }
  }
});

test("calendar settings remain independent of summary settings and other workspaces", async t => {
  const f = fixture(t); const headers = await signed(f);
  const summary = { ...DEFAULT_SETTINGS, prompt: "Keep supported decisions.", language: "French", linear: { teamId: null, projectId: null, assigneeId: null, labelIds: [] } };
  assert.equal((await request(f, "/api/settings", headers, "POST", summary)).status, 200);
  const overviewBefore = await (await request(f, "/api/overview", headers)).json() as { settings: unknown };
  await configure(f, headers, 7, 0);
  const overviewAfter = await (await request(f, "/api/overview", headers)).json() as { settings: unknown };
  assert.deepEqual(overviewAfter.settings, overviewBefore.settings);
  assert.equal((await request(f, "/api/settings", headers, "POST", { ...summary, language: "Japanese" })).status, 200);
  assert.deepEqual(await upcoming(f, headers), { meetings: [], lookaheadDays: 7, reminderMinutes: 0 });
  f.sqlite.exec("UPDATE sessions SET organization_id = 'other'");
  assert.deepEqual(await upcoming(f, headers), { meetings: [], lookaheadDays: 30, reminderMinutes: 10 });
  await configure(f, headers, 90, 60);
  f.sqlite.exec("UPDATE sessions SET organization_id = 'org'");
  assert.deepEqual(await upcoming(f, headers), { meetings: [], lookaheadDays: 7, reminderMinutes: 0 });
  const overview = await (await request(f, "/api/overview", headers)).json() as { settings: { language: string } };
  assert.equal(overview.settings.language, "Japanese");
});

test("upcoming filters invalid, expired, cancelled, all-day and non-Meet events using instant boundaries and ascending order", async t => {
  const f = fixture(t); const headers = await signed(f); await connect(f);
  event(f, "utc-later", iso(NOW + 20 * 60_000));
  event(f, "offset-later", "2031-01-15T04:10:00-08:00", "2031-01-15T05:10:00-08:00");
  event(f, "offset-earlier", "2031-01-16T02:05:00+14:00", "2031-01-16T03:05:00+14:00");
  event(f, "at-now", iso(NOW));
  event(f, "before-horizon", iso(NOW + 30 * DAY - 1), iso(NOW + 30 * DAY + 3600_000));
  event(f, "at-horizon", iso(NOW + 30 * DAY), iso(NOW + 30 * DAY + 3600_000));
  event(f, "after-horizon", iso(NOW + 30 * DAY + 1), iso(NOW + 30 * DAY + 3600_000));
  event(f, "already-started", iso(NOW - 1));
  event(f, "expired", iso(NOW - 3600_000), iso(NOW - 1));
  event(f, "cancelled", undefined, undefined, MEET, "cancelled");
  event(f, "all-day", "2031-01-16", "2031-01-17");
  event(f, "bad-start", "not-a-date");
  event(f, "bad-end", undefined, "not-a-date");
  event(f, "zero-duration", iso(NOW + 60_000), iso(NOW + 60_000));
  event(f, "reversed", iso(NOW + 120_000), iso(NOW + 60_000));
  for (const [id, url] of [
    ["no-link", null], ["non-meet", "https://video.example/abc-defg-hij"],
    ["insecure", "http://meet.google.com/abc-defg-hij"],
    ["lookalike", "https://meet.google.com.untrusted.example/abc-defg-hij"],
    ["invalid-code", "https://meet.google.com/not-a-meeting"],
  ] as const) event(f, id, undefined, undefined, url);
  const value = await upcoming(f, headers);
  assert.deepEqual(value.meetings.map(meeting => meeting.id), ["at-now", "offset-earlier", "offset-later", "utc-later", "before-horizon"]);
  assert.equal(value.lookaheadDays, 30); assert.equal(value.reminderMinutes, 10);
  assert.equal(f.provider.mock.callCount(), 0);
  noCapture(f);
});

test("upcoming applies the configured horizon without inheriting the history list's 500-row cap", async t => {
  const f = fixture(t); const headers = await signed(f); await connect(f);
  for (let index = 0; index < 501; index++) {
    event(f, `near-${index}`, iso(NOW + (index + 1) * 60_000), iso(NOW + (index + 2) * 60_000));
    event(f, `far-${index}`, iso(NOW + 8 * DAY + index * 60_000), iso(NOW + 8 * DAY + (index + 1) * 60_000));
  }
  await configure(f, headers, 7, 10);
  const history = await listMeetings(f.env, "org");
  assert.equal(history.length, 500);
  assert.ok(history.every(meeting => meeting.id.startsWith("far-")));
  const value = await upcoming(f, headers);
  assert.deepEqual(value.meetings.map(meeting => meeting.id), Array.from({ length: 501 }, (_, index) => `near-${index}`));
  assert.equal(value.lookaheadDays, 7);
  assert.equal(f.provider.mock.callCount(), 0);
  noCapture(f);
});

test("Calendar sync uses the configured horizon on every page and reconciles only that tenant's window", async t => {
  const f = fixture(t); const headers = await signed(f); await connect(f);
  await configure(f, headers, 7, 5);
  event(f, "stale-inside", iso(NOW + 6 * DAY), iso(NOW + 6 * DAY + 3600_000));
  event(f, "cached-outside", iso(NOW + 8 * DAY), iso(NOW + 8 * DAY + 3600_000));
  event(f, "other-tenant", undefined, undefined, MEET, "confirmed", "other");
  let calls = 0;
  f.provider.mock.mockImplementation(async (input, init) => {
    const url = new URL(String(input)); calls++;
    assert.equal(url.origin + url.pathname, "https://www.googleapis.com/calendar/v3/calendars/primary/events");
    assert.equal(url.searchParams.get("timeMin"), iso(NOW));
    assert.equal(url.searchParams.get("timeMax"), iso(NOW + 7 * DAY));
    assert.equal(url.searchParams.get("singleEvents"), "true");
    assert.equal(url.searchParams.get("orderBy"), "startTime");
    assert.equal(init?.method ?? "GET", "GET");
    assert.equal(init?.redirect, "manual");
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer test-calendar-token");
    assert.equal(url.searchParams.get("pageToken"), calls === 1 ? null : "second");
    assert.ok(calls <= 2);
    return Response.json(calls === 1 ? { items: [], nextPageToken: "second" } : { items: [{ id: "fresh", summary: "Fresh", start: { dateTime: iso(NOW + 6 * DAY) }, end: { dateTime: iso(NOW + 6 * DAY + 3600_000) }, hangoutLink: MEET, status: "confirmed" }] });
  });
  assert.deepEqual(await syncCalendar(f.env, "org"), { fetched: 1, saved: 1 });
  assert.equal(calls, 2);
  const history = await listMeetings(f.env, "org");
  assert.deepEqual(history.map(meeting => meeting.title).sort(), ["Fresh", "cached-outside"]);
  assert.deepEqual((await listMeetings(f.env, "other")).map(meeting => meeting.id), ["other-tenant"]);
  assert.deepEqual((await upcoming(f, headers)).meetings.map(meeting => meeting.title), ["Fresh"]);
  noCapture(f);
});

test("Calendar sync defaults to 30 days and normalizes RFC3339 offset instants to UTC", async t => {
  const f = fixture(t); await connect(f);
  f.provider.mock.mockImplementation(async input => {
    const url = new URL(String(input));
    assert.equal(url.origin + url.pathname, "https://www.googleapis.com/calendar/v3/calendars/primary/events");
    assert.equal(url.searchParams.get("timeMin"), iso(NOW));
    assert.equal(url.searchParams.get("timeMax"), iso(NOW + 30 * DAY));
    return Response.json({ items: [{ id: "offset", summary: "Offset meeting", start: { dateTime: "2031-01-16T02:05:00+14:00" }, end: { dateTime: "2031-01-15T05:05:00-08:00" }, conferenceData: { entryPoints: [{ entryPointType: "video", uri: MEET }] }, status: "confirmed" }] });
  });
  assert.deepEqual(await syncCalendar(f.env, "org"), { fetched: 1, saved: 1 });
  const meetings = await listMeetings(f.env, "org");
  assert.equal(meetings.length, 1);
  assert.equal(meetings[0].startTime, "2031-01-15T12:05:00.000Z");
  assert.equal(meetings[0].endTime, "2031-01-15T13:05:00.000Z");
  assert.equal(meetings[0].meetUrl, MEET);
  assert.equal(f.provider.mock.callCount(), 1);
  noCapture(f);
});

test("Calendar sync removes declined-self candidates from upcoming while retaining other attendees' declines and tentative invitations", async t => {
  const f = fixture(t); const headers = await signed(f); await connect(f);
  const candidates = [
    { id: "accepted", summary: "Accepted", attendees: [{ self: true, responseStatus: "accepted" }] },
    { id: "other-declined", summary: "Other declined", attendees: [{ self: false, responseStatus: "declined" }, { self: true, responseStatus: "accepted" }] },
    { id: "needs-action", summary: "Needs action", attendees: [{ self: true, responseStatus: "needsAction" }] },
    { id: "tentative", summary: "Tentative", attendees: [{ self: true, responseStatus: "tentative" }] },
    { id: "declined", summary: "Declined", attendees: [{ self: true, responseStatus: "declined" }] },
  ];
  f.provider.mock.mockImplementation(async () => Response.json({ items: candidates.map((candidate, index) => ({ ...candidate, start: { dateTime: iso(NOW + (index + 1) * 60_000) }, end: { dateTime: iso(NOW + (index + 2) * 60_000) }, hangoutLink: MEET, status: "confirmed" })) }));
  await syncCalendar(f.env, "org");
  assert.deepEqual((await upcoming(f, headers)).meetings.map(meeting => meeting.title), ["Accepted", "Other declined", "Needs action", "Tentative"]);
  f.provider.mock.mockImplementation(async () => Response.json({ items: [{ ...candidates[0], attendees: [{ self: true, responseStatus: "declined" }], start: { dateTime: iso(NOW + 60_000) }, end: { dateTime: iso(NOW + 120_000) }, hangoutLink: MEET, status: "confirmed" }] }));
  await syncCalendar(f.env, "org");
  assert.deepEqual((await upcoming(f, headers)).meetings, []);
  assert.equal(f.provider.mock.callCount(), 2);
  noCapture(f);
});
