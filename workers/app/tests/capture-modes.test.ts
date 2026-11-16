import assert from "node:assert/strict";
import test from "node:test";
import type { TestContext } from "node:test";
import { DatabaseSync } from "node:sqlite";
import type { SQLInputValue } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { controlCapture, dispatchCaptures, getCaptureSchedule, saveCapturePolicy, scheduleCapture } from "../src/capture-scheduling.ts";
import { saveMeetingSettings, saveSettings } from "../src/settings.ts";
import { HttpError } from "../src/runtime.ts";
import type { Database, Env, Statement } from "../src/runtime.ts";

type Modes = { notesEnabled: boolean; liveEnabled: boolean };
const MEET_URL = "https://meet.google.com/abc-defg-hij";
const NOTES_ONLY: Modes = { notesEnabled: true, liveEnabled: false };
const LIVE_ONLY: Modes = { notesEnabled: false, liveEnabled: true };
const DISABLED: Modes = { notesEnabled: false, liveEnabled: false };

function fixture(t: TestContext) {
  const provider = t.mock.method(globalThis, "fetch", (async () => { assert.fail("Capture scheduling must not contact providers"); }) as typeof fetch);
  const db = new DatabaseSync(":memory:");
  t.after(() => { try { assert.equal(provider.mock.callCount(), 0); } finally { db.close(); } });
  const directory = new URL("../../pipeline/migrations/", import.meta.url);
  for (const name of readdirSync(directory).filter(name => name.endsWith(".sql")).sort()) db.exec(readFileSync(new URL(name, directory), "utf8"));
  const binding: Database = {
    prepare(sql) {
      let args: SQLInputValue[] = [];
      const statement: Statement = {
        bind(...values) { args = values as SQLInputValue[]; return statement; },
        async first<T>() { return (db.prepare(sql).get(...args) ?? null) as T | null; },
        async all<T>() { return { results: db.prepare(sql).all(...args) as T[] }; },
        async run() { return { meta: { changes: Number(db.prepare(sql).run(...args).changes) } }; },
      }; return statement;
    },
    async batch(statements) { db.exec("BEGIN IMMEDIATE"); try { const results = []; for (const statement of statements) results.push(await statement.run()); db.exec("COMMIT"); return results; } catch (error) { db.exec("ROLLBACK"); throw error; } },
  };
  const calls: Array<{ path: string; method: string; body: string }> = [];
  const env = {
    JOBS: binding,
    CAPTURE_PIPELINE: { async fetch() { assert.fail("Scheduling must not create a recording attempt"); } },
    CAPTURE_RUNNER: { async fetch(request: Request) { calls.push({ path: new URL(request.url).pathname, method: request.method, body: await request.text() }); return Response.json({ phase: "awaiting_activation" }, { status: 202 }); } },
    INGEST_SCHEDULER_TOKEN: "test-ingestion-secret-at-least-32-bytes",
    SCHEDULER_TOKEN: "test-runner-secret-at-least-32-bytes",
  } as unknown as Env;
  const now = Date.now();
  db.exec("INSERT INTO organizations (id,name) VALUES ('org','Team'); INSERT INTO oauth_connections (organization_id,provider,encrypted_tokens,version) VALUES ('org','google','encrypted','v1')");
  db.prepare(`INSERT INTO calendar_events (organization_id,id,google_event_id,title,start_time,end_time,meet_url,status,synced_at,attendees_json,connection_version)
    VALUES ('org','cal_event','event','Meeting',?,?,?,'confirmed',?,?,'v1')`).run(new Date(now + 30_000).toISOString(), new Date(now + 3600_000).toISOString(), MEET_URL, now, JSON.stringify([{ email: "bot@example.com", responseStatus: "accepted" }]));
  const workspace = (modes: Modes) => saveSettings(env, "org", {
    model: "@cf/meta/llama-3.3-70b-instruct-fp8-fast", prompt: "Summarize supported meeting decisions.", language: "English",
    linear: { teamId: null, projectId: null, assigneeId: null, labelIds: [] },
    assistant: { ...modes, livePrompt: "Answer explicit questions using supported context.", audience: "private", toolNames: [] },
  });
  const meeting = (modes: { notesEnabled?: boolean | null; liveEnabled?: boolean | null }) => saveMeetingSettings(env, "org", "cal_event", { assistant: modes });
  const enable = () => saveCapturePolicy(env, "org", { enabled: true, botEmail: "bot@example.com", consentAcknowledged: true });
  return { env, calls, now, workspace, meeting, enable };
}
type Fixture = ReturnType<typeof fixture>;

async function assertStart(f: Fixture, expected: Modes) {
  const scheduled = await getCaptureSchedule(f.env, "org", "cal_event");
  assert.equal(scheduled?.status, "awaiting_admission");
  assert.ok(scheduled.runId);
  assert.notEqual(scheduled.runId, "cal_event");
  assert.equal(scheduled.meetUrl, MEET_URL);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].path, "/internal/schedules/start");
  assert.equal(f.calls[0].method, "POST");
  assert.deepEqual(JSON.parse(f.calls[0].body), { runId: scheduled.runId, meetUrl: MEET_URL, config: expected });
  return scheduled;
}

test("live-only capture sends notes off and keeps its dispatched mode snapshot", async t => {
  const f = fixture(t);
  await f.workspace(LIVE_ONLY);
  await assert.rejects(scheduleCapture(f.env, "org", "cal_event", f.now), error => error instanceof HttpError && error.status === 409);
  assert.equal(await getCaptureSchedule(f.env, "org", "cal_event"), null);
  await f.enable();
  const queued = await scheduleCapture(f.env, "org", "cal_event", f.now);
  assert.equal(queued.status, "queued");
  assert.equal(f.calls.length, 0, "scheduling alone must not start the runner");
  await dispatchCaptures(f.env, f.now);
  await assertStart(f, LIVE_ONLY);
  const dispatchedBody = f.calls[0].body;
  await f.workspace(NOTES_ONLY);
  await f.meeting(DISABLED);
  assert.equal(f.calls[0].body, dispatchedBody);
  assert.deepEqual(JSON.parse(f.calls[0].body).config, LIVE_ONLY, "later settings cannot rewrite the started run");
});

test("notes-only capture sends live off without bypassing manual admission and recording consent", async t => {
  const f = fixture(t);
  await f.workspace(NOTES_ONLY);
  await f.enable();
  await scheduleCapture(f.env, "org", "cal_event", f.now);
  await dispatchCaptures(f.env, f.now);
  const scheduled = await assertStart(f, NOTES_ONLY);
  for (const input of [undefined, { admitted_by_operator: true }, { admitted_by_operator: false, recording_permission_confirmed: true }, { admitted_by_operator: true, recording_permission_confirmed: false }]) {
    await assert.rejects(controlCapture(f.env, "org", "cal_event", "activate", input), error => error instanceof HttpError && error.status === 400);
  }
  assert.equal(f.calls.length, 1, "mode flags cannot activate recording");
  const input = { admitted_by_operator: true, recording_permission_confirmed: true };
  assert.equal((await controlCapture(f.env, "org", "cal_event", "activate", input)).status, 202);
  assert.equal(f.calls[1].path, "/internal/schedules/activate");
  assert.deepEqual(JSON.parse(f.calls[1].body), { runId: scheduled.runId, input });
});

test("both-disabled modes reject scheduling and invalidate queued work without a runner start", async t => {
  for (const scope of ["workspace", "meeting"] as const) await t.test(scope, async t => {
    const f = fixture(t);
    await f.enable();
    await f.workspace(NOTES_ONLY);
    const change = scope === "workspace" ? f.workspace : f.meeting;
    await change(DISABLED);
    await assert.rejects(scheduleCapture(f.env, "org", "cal_event", f.now), error => error instanceof HttpError && error.status === 409);
    assert.equal(await getCaptureSchedule(f.env, "org", "cal_event"), null);
    assert.equal(f.calls.length, 0);
    await change(NOTES_ONLY);
    await scheduleCapture(f.env, "org", "cal_event", f.now);
    await change(DISABLED);
    await dispatchCaptures(f.env, f.now);
    assert.equal(f.calls.length, 0, "disabled queued captures must not reach the runner");
    assert.equal((await getCaptureSchedule(f.env, "org", "cal_event"))?.status, "invalidated");
  });
});

test("dispatch resolves current workspace settings and meeting overrides instead of queued mode values", async t => {
  await t.test("workspace changes before dispatch", async t => {
    const f = fixture(t);
    await f.enable();
    await f.workspace(NOTES_ONLY);
    await scheduleCapture(f.env, "org", "cal_event", f.now);
    await f.workspace(LIVE_ONLY);
    await dispatchCaptures(f.env, f.now);
    await assertStart(f, LIVE_ONLY);
  });
  await t.test("meeting changes and reset inherit current workspace fields", async t => {
    const f = fixture(t);
    await f.enable();
    await f.workspace(NOTES_ONLY);
    await f.meeting(LIVE_ONLY);
    await scheduleCapture(f.env, "org", "cal_event", f.now);
    await f.meeting({ notesEnabled: null, liveEnabled: false });
    await dispatchCaptures(f.env, f.now);
    await assertStart(f, NOTES_ONLY);
  });
});
