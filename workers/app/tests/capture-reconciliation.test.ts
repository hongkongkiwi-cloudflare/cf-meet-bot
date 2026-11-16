import assert from "node:assert/strict";
import test from "node:test";
import type { TestContext } from "node:test";
import { DatabaseSync } from "node:sqlite";
import type { SQLInputValue } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { dispatchCaptures, getCaptureSchedule, saveCapturePolicy, scheduleCapture } from "../src/capture-scheduling.ts";
import type { Env } from "../src/runtime.ts";
import { D1IngestionRepository } from "../../pipeline/src/ingestion-repository.ts";
import type { IngestionD1Binding, IngestionD1Statement } from "../../pipeline/src/ingestion-repository.ts";
import { handleIngestion } from "../../pipeline/src/ingestion.ts";
import type { IngestionDependencies } from "../../pipeline/src/ingestion-contract.ts";

const ADMIN = "admin-secret-that-is-at-least-32-bytes";
const SIGNING = "signing-secret-that-is-at-least-32-bytes";
const SCHEDULER = "scheduler-secret-that-is-at-least-32-bytes";
const RUNNER = "runner-secret-that-is-at-least-32-bytes";
const OTHER_MEET_URL = "https://meet.google.com/xxx-yyyy-zzz";
interface ScheduleState { status: string; run_id: string | null; dispatched_at: number | null }
interface RunnerCall {
  path: string;
  body: Record<string, unknown>;
  original: ScheduleState | null;
  queued: ScheduleState | null;
}

async function fixture(t: TestContext) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const directory = new URL("../../pipeline/migrations/", import.meta.url);
  for (const name of readdirSync(directory).filter(name => name.endsWith(".sql")).sort()) db.exec(readFileSync(new URL(name, directory), "utf8"));
  const binding: IngestionD1Binding = {
    prepare(sql) {
      let args: SQLInputValue[] = [];
      const statement: IngestionD1Statement = {
        bind(...values) { args = values as SQLInputValue[]; return statement; },
        async first<T>() { return (db.prepare(sql).get(...args) ?? null) as T | null; },
        async all<T>() { return { results: db.prepare(sql).all(...args) as T[] }; },
        async run() { return { meta: { changes: Number(db.prepare(sql).run(...args).changes) } }; },
      }; return statement;
    },
    async batch(statements) {
      db.exec("BEGIN IMMEDIATE");
      try { const results = []; for (const statement of statements) results.push(await statement.run()); db.exec("COMMIT"); return results; }
      catch (error) { db.exec("ROLLBACK"); throw error; }
    },
  };
  const now = Date.now();
  const deps: IngestionDependencies = {
    repository: new D1IngestionRepository(binding, () => crypto.randomUUID(), true),
    adminToken: ADMIN, signingKey: SIGNING, schedulerToken: SCHEDULER, organizationId: "legacy-org", now: () => now,
    storage: { async put() {} }, outbox: { async dispatch() {} },
  };
  const state = (org: string): ScheduleState | null => {
    const row = db.prepare("SELECT status,run_id,dispatched_at FROM capture_schedules WHERE organization_id = ? AND meeting_id = 'cal_event' ORDER BY revision DESC LIMIT 1").get(org);
    return row ? { ...row } as unknown as ScheduleState : null;
  };
  const calls: RunnerCall[] = [];
  let loseStart = true;
  let stop = async () => new Response(null, { status: 200 });
  const env = {
    JOBS: binding,
    CAPTURE_PIPELINE: { fetch(request: Request) { return handleIngestion(request, deps); } },
    CAPTURE_RUNNER: { async fetch(request: Request) {
      const path = new URL(request.url).pathname, body = await request.json() as Record<string, unknown>;
      calls.push({ path, body, original: state("org"), queued: state("other") });
      if (path === "/internal/schedules/stop") return stop();
      if (path !== "/internal/schedules/start") throw new Error("Unexpected runner action");
      if (loseStart) { loseStart = false; throw new TypeError("Simulated lost browser-start response"); }
      return Response.json({ phase: "awaiting_activation" }, { status: 202 });
    } },
    INGEST_SCHEDULER_TOKEN: SCHEDULER, SCHEDULER_TOKEN: RUNNER,
  } as unknown as Env;
  db.exec("INSERT INTO organizations (id,name) VALUES ('org','Team'),('other','Other'); INSERT INTO oauth_connections (organization_id,provider,encrypted_tokens,version) VALUES ('org','google','encrypted','v1'),('other','google','encrypted','v1');");
  for (const [org, meetUrl] of [["org", "https://meet.google.com/abc-defg-hij"], ["other", OTHER_MEET_URL]]) {
    db.prepare(`INSERT INTO calendar_events (organization_id,id,google_event_id,title,start_time,end_time,meet_url,status,synced_at,attendees_json,connection_version)
      VALUES (?,'cal_event','event','Meeting',?,?,?,'confirmed',?,?,'v1')`).run(org, new Date(now + 30_000).toISOString(), new Date(now + 3600_000).toISOString(), meetUrl, now, JSON.stringify([{ email: "bot@example.com", responseStatus: "accepted" }]));
    await saveCapturePolicy(env, org, { enabled: true, botEmail: "bot@example.com", consentAcknowledged: true });
  }
  const original = await scheduleCapture(env, "org", "cal_event", now);
  await dispatchCaptures(env, now);
  const unknown = (await getCaptureSchedule(env, "org", "cal_event"))!;
  assert.equal(unknown.status, "unknown", "The fixture must reproduce a lost start response through the public dispatcher");
  assert.ok(unknown.runId);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, "/internal/schedules/start");
  assert.equal(calls[0].body.runId, unknown.runId);
  const queued = await scheduleCapture(env, "other", "cal_event", now);
  assert.equal(queued.status, "queued");
  return {
    db, env, now, calls, original, unknown, queued, state,
    age(milliseconds: number) { db.prepare("UPDATE capture_schedules SET dispatched_at = ? WHERE id = ?").run(now - milliseconds, original.id); },
    respondToStop(callback: typeof stop) { stop = callback; },
  };
}

function assertStopIntent(call: RunnerCall, runId: string, dispatchedAt: number) {
  assert.equal(call.path, "/internal/schedules/stop");
  assert.deepEqual(call.body, { runId }, "Stop must target only the persisted ambiguous run, not caller-supplied tenant or meeting data");
  assert.ok(call.original && ["invalidated", "cancelled"].includes(call.original.status), "Persist capture revocation before asking the runner to stop");
  assert.equal(call.original.run_id, runId);
  assert.equal(call.original.dispatched_at, dispatchedAt, "Pending stop still owns the global slot");
  assert.equal(call.queued?.status, "queued");
  assert.equal(call.queued?.run_id, null);
}

function assertQueuedStarted(f: Awaited<ReturnType<typeof fixture>>) {
  const started = f.calls.at(-1)!;
  const queued = f.state("other")!;
  assert.equal(started.path, "/internal/schedules/start");
  assert.equal(queued.status, "awaiting_admission");
  assert.ok(queued.run_id);
  assert.notEqual(queued.run_id, f.unknown.runId, "An unknown start is never replayed");
  assert.equal(started.body.runId, queued.run_id);
  assert.equal(started.body.meetUrl, OTHER_MEET_URL, "The next start uses its own tenant's authoritative Calendar snapshot");
  assert.equal(started.original?.dispatched_at, null, "Only a confirmed stop releases the slot before the next start");
  assert.ok(started.original && ["invalidated", "cancelled"].includes(started.original.status));
  assert.deepEqual({ ...f.db.prepare("SELECT organization_id,meeting_id,schedule_id FROM capture_run_bindings WHERE run_id = ?").get(queued.run_id)! }, {
    organization_id: "other", meeting_id: "cal_event", schedule_id: f.queued.id,
  });
}

test("an ambiguous start reserves the global pilot slot until the 120-second reconciliation deadline", async t => {
  const f = await fixture(t);
  for (const age of [60_000, 119_999]) {
    f.age(age);
    await dispatchCaptures(f.env, f.now);
    assert.deepEqual(f.calls.map(call => call.path), ["/internal/schedules/start"], "Before the deadline, neither stop nor a second start is allowed");
    assert.deepEqual(f.state("org"), { status: "unknown", run_id: f.unknown.runId, dispatched_at: f.now - age });
    assert.deepEqual(f.state("other"), { status: "queued", run_id: null, dispatched_at: null });
  }
});

test("an aged unknown start persists stop intent and waits for confirmed stop before dispatching another tenant", async t => {
  const f = await fixture(t);
  f.age(121_000);
  let entered!: () => void, confirm!: (response: Response) => void;
  const stopEntered = new Promise<void>(resolve => { entered = resolve; });
  const stopResponse = new Promise<Response>(resolve => { confirm = resolve; });
  f.respondToStop(() => { entered(); return stopResponse; });
  const dispatch = dispatchCaptures(f.env, f.now);
  try {
    assert.equal(await Promise.race([stopEntered.then(() => "stop"), dispatch.then(() => "done")]), "stop", "Cron must reconcile a 121-second-old unknown run even though its Calendar event has not ended");
    assert.deepEqual(f.calls.map(call => call.path), ["/internal/schedules/start", "/internal/schedules/stop"]);
    assertStopIntent(f.calls[1], f.unknown.runId!, f.now - 121_000);
    assert.equal(f.state("org")?.dispatched_at, f.now - 121_000);
    assert.equal(f.state("other")?.status, "queued", "An in-flight stop is not confirmation");
  } finally {
    confirm(new Response(null, { status: 200 }));
    await dispatch;
  }
  assert.deepEqual(f.calls.map(call => call.path), ["/internal/schedules/start", "/internal/schedules/stop", "/internal/schedules/start"]);
  assertQueuedStarted(f);
  await dispatchCaptures(f.env, f.now);
  assert.equal(f.calls.length, 3, "Subsequent cron must not replay either start or the already-confirmed stop");
});

test("failed and timed-out reconciliation stops keep the global slot reserved and retry stop on later cron", async t => {
  for (const failure of ["502", "timeout"] as const) await t.test(failure, async t => {
    const f = await fixture(t);
    f.age(121_000);
    f.respondToStop(async () => {
      if (failure === "timeout") throw new DOMException("Simulated runner stop timeout", "TimeoutError");
      return new Response(null, { status: 502 });
    });
    await dispatchCaptures(f.env, f.now);
    assert.deepEqual(f.calls.map(call => call.path), ["/internal/schedules/start", "/internal/schedules/stop"], "An aged unknown must attempt stop without replaying start");
    assertStopIntent(f.calls[1], f.unknown.runId!, f.now - 121_000);
    assert.equal(f.state("org")?.dispatched_at, f.now - 121_000, "Failure is not proof that the browser stopped");
    assert.deepEqual(f.state("other"), { status: "queued", run_id: null, dispatched_at: null });
    await dispatchCaptures(f.env, f.now + 60_000);
    assert.deepEqual(f.calls.map(call => call.path), ["/internal/schedules/start", "/internal/schedules/stop", "/internal/schedules/stop"]);
    assertStopIntent(f.calls[2], f.unknown.runId!, f.now - 121_000);
    assert.equal(f.state("org")?.dispatched_at, f.now - 121_000);
    assert.equal(f.state("other")?.status, "queued");
    f.respondToStop(async () => new Response(null, { status: 200 }));
    await dispatchCaptures(f.env, f.now + 120_000);
    assert.deepEqual(f.calls.map(call => call.path), ["/internal/schedules/start", "/internal/schedules/stop", "/internal/schedules/stop", "/internal/schedules/stop", "/internal/schedules/start"]);
    assertStopIntent(f.calls[3], f.unknown.runId!, f.now - 121_000);
    assertQueuedStarted(f);
    await dispatchCaptures(f.env, f.now + 120_000);
    assert.equal(f.calls.length, 5);
  });
});
