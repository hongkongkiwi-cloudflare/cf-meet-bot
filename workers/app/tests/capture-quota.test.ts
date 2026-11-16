import assert from "node:assert/strict";
import test from "node:test";
import type { TestContext } from "node:test";
import { DatabaseSync } from "node:sqlite";
import type { SQLInputValue } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { cancelCapture, dispatchCaptures, getCaptureSchedule, saveCapturePolicy, scheduleCapture } from "../src/capture-scheduling.ts";
import { getOperationalHealth, saveUsageLimits } from "../src/operations.ts";
import type { AuthSession } from "../src/auth.ts";
import { HttpError } from "../src/runtime.ts";
import type { Database, Env, Statement } from "../src/runtime.ts";

const NOW = Date.parse("2031-06-15T12:00:00Z");
const auth: AuthSession = { userId: "owner", organizationId: "org", role: "owner", tokenHash: "fixture-session", email: "owner@example.test", organizationName: "Team", csrfToken: "fixture-csrf" };
const other: AuthSession = { ...auth, organizationId: "other" };

function fixture(t: TestContext, durationMs = 3600_000, startStatus = 202) {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  t.mock.method(globalThis, "fetch", async () => assert.fail("Capture quota checks must not contact a provider"));
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const directory = new URL("../../pipeline/migrations/", import.meta.url);
  for (const name of readdirSync(directory).filter(name => name.endsWith(".sql")).sort()) db.exec(readFileSync(new URL(name, directory), "utf8"));
  class Query implements Statement {
    readonly sql: string;
    values: SQLInputValue[] = [];
    constructor(sql: string) { this.sql = sql; }
    bind(...values: unknown[]) { this.values = values as SQLInputValue[]; return this; }
    async first<T>() { return (db.prepare(this.sql).get(...this.values) ?? null) as T | null; }
    async all<T>() { return { results: db.prepare(this.sql).all(...this.values) as T[] }; }
    execute() { return { meta: { changes: Number(db.prepare(this.sql).run(...this.values).changes) } }; }
    async run() { return this.execute(); }
  }
  const binding: Database = { prepare: sql => new Query(sql), async batch(statements) {
    db.exec("BEGIN IMMEDIATE");
    try { const results = statements.map(statement => (statement as Query).execute()); db.exec("COMMIT"); return results; }
    catch (error) { db.exec("ROLLBACK"); throw error; }
  } };
  const calls: string[] = [];
  const env = {
    JOBS: binding,
    CAPTURE_PIPELINE: { async fetch() { return assert.fail("Scheduling must not invoke ingestion"); } },
    CAPTURE_RUNNER: { async fetch(request: Request) {
      const path = new URL(request.url).pathname;
      calls.push(path);
      return Response.json({}, { status: path.endsWith("/start") ? startStatus : 202 });
    } },
    INGEST_SCHEDULER_TOKEN: "fixture-ingest-scheduler-token-32-bytes",
    SCHEDULER_TOKEN: "fixture-capture-scheduler-token-32-bytes",
  } as unknown as Env;
  db.exec(`INSERT INTO users VALUES ('owner','owner-sub','owner@example.test',1);
    INSERT INTO organizations (id,name) VALUES ('org','Team'),('other','Other');
    INSERT INTO memberships VALUES ('org','owner','owner'),('other','owner','owner');
    INSERT INTO oauth_connections (organization_id,provider,encrypted_tokens,version)
      VALUES ('org','google','encrypted','v1'),('other','google','encrypted','v1');`);
  for (const org of ["org", "other"]) {
    db.prepare(`INSERT INTO calendar_events (organization_id,id,google_event_id,title,start_time,end_time,meet_url,status,synced_at,attendees_json,connection_version)
      VALUES (?,'cal_event','event','Meeting',?,?,'https://meet.google.com/abc-defg-hij','confirmed',?,?,'v1')`)
      .run(org, new Date(NOW + 30_000).toISOString(), new Date(NOW + 30_000 + durationMs).toISOString(), NOW, JSON.stringify([{ email: "bot@example.test", responseStatus: "accepted" }]));
  }
  const enable = (org = "org") => saveCapturePolicy(env, org, { enabled: true, botEmail: "bot@example.test", consentAcknowledged: true });
  const limit = (session: AuthSession, seconds: number) => saveUsageLimits(env, session, { capture_seconds: seconds, transcription_seconds: 360000, summary_requests: 1000, assistant_requests: 1000 });
  const used = async (session = auth) => (await getOperationalHealth(env, session)).used.capture_seconds;
  return { db, env, calls, enable, limit, used };
}

test("queued captures reserve event duration once per revision and cancellation releases the budget", async t => {
  for (const [name, durationMs, seconds] of [["one hour", 3600_000, 3600], ["native three-hour cap", 4 * 3600_000, 10800], ["positive subsecond minimum", 250, 1]] as const) {
    await t.test(name, async t => {
      const f = fixture(t, durationMs);
      await f.enable(); await f.limit(auth, seconds);
      const first = await scheduleCapture(f.env, "org", "cal_event", NOW, { userId: auth.userId });
      assert.equal(first.status, "queued");
      assert.equal(first.runId, null);
      assert.equal(await f.used(), seconds);
      const retry = await scheduleCapture(f.env, "org", "cal_event", NOW + 1000, { userId: auth.userId });
      assert.equal(retry.id, first.id);
      assert.equal(retry.revision, first.revision);
      assert.equal(await f.used(), seconds, "Retrying a fully reserved schedule must not charge again");
      assert.equal(await cancelCapture(f.env, "other", "cal_event", { userId: other.userId }), false);
      assert.equal(await f.used(), seconds);
      assert.equal(await cancelCapture(f.env, "org", "cal_event", { userId: auth.userId }), true);
      assert.equal((await getCaptureSchedule(f.env, "org", "cal_event"))?.status, "cancelled");
      assert.equal(await f.used(), 0);
      assert.equal(await cancelCapture(f.env, "org", "cal_event", { userId: auth.userId }), false);
      assert.equal(await f.used(), 0);
      const replacement = await scheduleCapture(f.env, "org", "cal_event", NOW, { userId: auth.userId });
      assert.notEqual(replacement.id, first.id);
      assert.ok(replacement.revision > first.revision);
      assert.equal(await f.used(), seconds, "A new revision must reserve again after definitive release");
      assert.deepEqual(f.calls, []);
    });
  }
});

test("capture quota exhaustion rejects scheduling before any schedule row or runner call and isolates tenants", async t => {
  for (const seconds of [0, 3599]) {
    await t.test(`capture_seconds=${seconds}`, async t => {
      const f = fixture(t);
      await f.enable(); await f.enable("other");
      await f.limit(auth, seconds); await f.limit(other, 3600);
      await assert.rejects(scheduleCapture(f.env, "org", "cal_event", NOW, { userId: auth.userId }), (error: unknown) => error instanceof HttpError && error.status === 429);
      assert.equal(await getCaptureSchedule(f.env, "org", "cal_event"), null);
      assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM capture_schedules WHERE organization_id = 'org'").get()!.n, 0);
      assert.equal(await f.used(), 0);
      await dispatchCaptures(f.env, NOW);
      assert.deepEqual(f.calls, []);
      const foreign = await scheduleCapture(f.env, "other", "cal_event", NOW, { userId: other.userId });
      assert.equal(foreign.status, "queued");
      assert.equal(await f.used(other), 3600);
      assert.equal(await f.used(), 0);
      assert.equal(await cancelCapture(f.env, "org", "cal_event", { userId: auth.userId }), false);
      assert.equal((await getCaptureSchedule(f.env, "other", "cal_event"))?.id, foreign.id);
      assert.equal(await f.used(other), 3600);
    });
  }
});

test("dispatched capture reservations stay charged after confirmed stops or invalidation", async t => {
  for (const outcome of ["cancel admitted", "cancel ambiguous", "invalidate admitted"] as const) {
    await t.test(outcome, async t => {
      const f = fixture(t, 3600_000, outcome === "cancel ambiguous" ? 503 : 202);
      await f.enable(); await f.limit(auth, 3600);
      await scheduleCapture(f.env, "org", "cal_event", NOW, { userId: auth.userId });
      await dispatchCaptures(f.env, NOW);
      const dispatched = await getCaptureSchedule(f.env, "org", "cal_event");
      assert.equal(dispatched?.status, outcome === "cancel ambiguous" ? "unknown" : "awaiting_admission");
      assert.ok(dispatched?.runId);
      assert.deepEqual(f.calls, ["/internal/schedules/start"]);
      if (outcome === "invalidate admitted") {
        await saveCapturePolicy(f.env, "org", { enabled: false, botEmail: "bot@example.test", consentAcknowledged: true });
        assert.equal((await getCaptureSchedule(f.env, "org", "cal_event"))?.status, "invalidated");
      } else {
        assert.equal(await cancelCapture(f.env, "org", "cal_event", { userId: auth.userId }), true);
        assert.equal((await getCaptureSchedule(f.env, "org", "cal_event"))?.status, "cancelled");
      }
      assert.deepEqual(f.calls, ["/internal/schedules/start", "/internal/schedules/stop"]);
      assert.equal(await f.used(), 3600, "A confirmed stop does not prove dispatched capture used no budget");
      assert.equal(await cancelCapture(f.env, "org", "cal_event", { userId: auth.userId }), false);
      assert.equal(await f.used(), 3600, "Repeated cancellation must not release a previously dispatched reservation");
      if (outcome === "invalidate admitted") await f.enable();
      await assert.rejects(scheduleCapture(f.env, "org", "cal_event", NOW, { userId: auth.userId }), (error: unknown) => error instanceof HttpError && error.status === 429);
      await dispatchCaptures(f.env, NOW);
      assert.equal(f.calls.filter(path => path === "/internal/schedules/start").length, 1);
    });
  }
});
