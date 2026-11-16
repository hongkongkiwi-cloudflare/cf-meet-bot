import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import type { SQLInputValue } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { captureEligibility, captureScheduleKey } from "../src/capture-policy.ts";
import type { CaptureEvent, CapturePolicy } from "../src/capture-policy.ts";
import { cancelCapture, capturePolicy, controlCapture, dispatchCaptures, getCaptureSchedule, saveCapturePolicy, scheduleCapture } from "../src/capture-scheduling.ts";
import { D1IngestionRepository } from "../../pipeline/src/ingestion-repository.ts";
import type { IngestionD1Binding, IngestionD1Statement } from "../../pipeline/src/ingestion-repository.ts";
import { handleIngestion } from "../../pipeline/src/ingestion.ts";
import type { IngestionDependencies } from "../../pipeline/src/ingestion-contract.ts";
import { D1ChunkIngestionRepository } from "../../pipeline/src/chunk-repository.ts";
import { handleChunkIngestion } from "../../pipeline/src/chunk-ingestion.ts";
import type { ChunkIngestionDependencies } from "../../pipeline/src/chunk-ingestion.ts";
import type { Env } from "../src/runtime.ts";
const ADMIN = "admin-secret-that-is-at-least-32-bytes";
const SIGNING = "signing-secret-that-is-at-least-32-bytes";
const SCHEDULER = "scheduler-secret-that-is-at-least-32-bytes";
function fixture() {
  const db = new DatabaseSync(":memory:");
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
    async batch(statements) { db.exec("BEGIN IMMEDIATE"); try { const results = []; for (const statement of statements) results.push(await statement.run()); db.exec("COMMIT"); return results; } catch (error) { db.exec("ROLLBACK"); throw error; } },
  };
  const repository = new D1IngestionRepository(binding, () => crypto.randomUUID(), true);
  const deps: IngestionDependencies = { repository, adminToken: ADMIN, signingKey: SIGNING, schedulerToken: SCHEDULER, organizationId: "legacy-org", now: Date.now, storage: { async put() {} }, outbox: { async dispatch() {} } };
  const chunkDeps: ChunkIngestionDependencies = { repository: new D1ChunkIngestionRepository(binding, () => crypto.randomUUID(), true), adminToken: ADMIN, signingKey: SIGNING, organizationId: "legacy-org", now: Date.now, storage: { async put() {} }, outbox: { async dispatch() {} } };
  const calls: string[] = [];
  const env = { JOBS: binding, CAPTURE_PIPELINE: { fetch(request: Request) { return handleIngestion(request, deps); } }, CAPTURE_RUNNER: { async fetch(request: Request) { calls.push(new URL(request.url).pathname); return Response.json({ phase: "awaiting_activation" }, { status: 202 }); } }, INGEST_SCHEDULER_TOKEN: SCHEDULER, SCHEDULER_TOKEN: "runner-secret-that-is-at-least-32-bytes" } as unknown as Env;
  const now = Date.now();
  db.exec("INSERT INTO organizations (id,name) VALUES ('org','Team'),('other','Other'); INSERT INTO oauth_connections (organization_id,provider,encrypted_tokens,version) VALUES ('org','google','encrypted','v1');");
  db.prepare(`INSERT INTO calendar_events (organization_id,id,google_event_id,title,start_time,end_time,meet_url,status,synced_at,attendees_json,connection_version)
    VALUES ('org','cal_event','event','Meeting',?,?, 'https://meet.google.com/abc-defg-hij','confirmed',?,?,'v1')`).run(new Date(now + 30_000).toISOString(), new Date(now + 3600_000).toISOString(), now, JSON.stringify([{ email: "bot@example.com", responseStatus: "accepted" }]));
  const enable = () => saveCapturePolicy(env, "org", { enabled: true, botEmail: "bot@example.com", consentAcknowledged: true });
  return { db, binding, env, deps, chunkDeps, calls, enable, now };
}
test("deleted meetings cannot schedule, dispatch or register via chunked or legacy fallback after cleanup", async () => {
  const f = fixture();
  try {
    await f.enable(); await scheduleCapture(f.env, "org", "cal_event"); await dispatchCaptures(f.env);
    const scheduled = await getCaptureSchedule(f.env, "org", "cal_event");
    const registered = await handleChunkIngestion(new Request("https://pipeline/internal/chunked-capture-attempts", { method: "POST", headers: { Authorization: `Bearer ${ADMIN}`, "Content-Type": "application/json" }, body: JSON.stringify({ runId: scheduled!.runId }) }), f.chunkDeps);
    assert.equal(registered.status, 201);
    const row = f.db.prepare("SELECT * FROM capture_attempts").get()!;
    f.db.prepare("INSERT INTO deleted_meetings VALUES ('org','cal_event',?)").run(f.now);
    f.db.exec("DELETE FROM meeting_heads; DELETE FROM meeting_jobs; DELETE FROM capture_attempts");
    await assert.rejects(scheduleCapture(f.env, "org", "cal_event"));
    const repository = new D1IngestionRepository(f.binding, () => crypto.randomUUID(), true);
    assert.equal(await repository.scheduledIdentity(row.run_id as string), null);
    const attempt = { runId: row.run_id as string, organizationId: "org", meetingId: "cal_event", generation: Number(row.generation), tokenHash: "a".repeat(64), expiresAt: f.now + 60_000, maxBytes: 100, current: true, tombstoned: false };
    assert.equal(await repository.registerScheduled({ ...attempt, scheduleId: row.schedule_id as string }), null);
    assert.equal(await repository.register(attempt), null);
    assert.equal(await repository.register({ ...attempt, runId: "new-legacy-run" }), null);
    f.db.exec("UPDATE capture_schedules SET status = 'queued', run_id = NULL, dispatched_at = NULL; UPDATE calendar_events SET capture_enabled = 1");
    await dispatchCaptures(f.env);
    assert.equal(f.calls.filter(path => path === "/internal/schedules/start").length, 1);
    assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM capture_attempts").get()!.n, 0);
  } finally { f.db.close(); }
});
test("capture policy does not coerce untrusted JSON booleans or identifiers", () => {
  for (const id of [null, 123, true]) assert.throws(() => captureScheduleKey(id as unknown as string, "meeting", 1));
  const event: CaptureEvent = { id: "meeting", meetUrl: "https://meet.google.com/abc-defg-hij", status: "confirmed", startTime: "2026-11-15T12:00:00Z", endTime: "2026-11-15T13:00:00Z", botInvited: true };
  const policy: CapturePolicy = { enabled: true, botEmail: "bot@example.com", consentAcknowledged: true };
  for (const value of ["true", 1, null]) {
    assert.equal(captureEligibility(event, { ...policy, enabled: value } as unknown as CapturePolicy, Date.parse(event.startTime)).eligible, false);
    assert.equal(captureEligibility(event, { ...policy, consentAcknowledged: value } as unknown as CapturePolicy, Date.parse(event.startTime)).eligible, false);
    assert.equal(captureEligibility({ ...event, botInvited: value } as unknown as CaptureEvent, policy, Date.parse(event.startTime)).eligible, false);
  }
});
test("policy defaults disabled and schedule is explicit, tenant scoped, revisioned and cancellable", async () => {
  const f = fixture(); try {
    assert.deepEqual(await capturePolicy(f.env, "org"), { enabled: false, botEmail: "", consentAcknowledged: false });
    await assert.rejects(scheduleCapture(f.env, "org", "cal_event"));
    await f.enable();
    await assert.rejects(scheduleCapture(f.env, "other", "cal_event"));
    const first = await scheduleCapture(f.env, "org", "cal_event");
    assert.equal(first.status, "queued");
    assert.equal((await scheduleCapture(f.env, "org", "cal_event")).id, first.id);
    assert.equal(await cancelCapture(f.env, "other", "cal_event"), false);
    assert.equal((await getCaptureSchedule(f.env, "org", "cal_event"))?.status, "queued");
    assert.equal(await cancelCapture(f.env, "org", "cal_event"), true);
    const second = await scheduleCapture(f.env, "org", "cal_event");
    assert.notEqual(second.id, first.id); assert.ok(second.revision > first.revision);
  } finally { f.db.close(); }
});
test("overlapping cron claims start once and the agent registers Calendar identity instead of run UUID", async () => {
  const f = fixture(); try {
    await f.enable(); await scheduleCapture(f.env, "org", "cal_event");
    await Promise.all([dispatchCaptures(f.env), dispatchCaptures(f.env)]);
    assert.deepEqual(f.calls, ["/internal/schedules/start"]);
    const scheduled = await getCaptureSchedule(f.env, "org", "cal_event");
    assert.equal(scheduled?.status, "awaiting_admission");
    const registration = await handleChunkIngestion(new Request("https://pipeline/internal/chunked-capture-attempts", { method: "POST", headers: { Authorization: `Bearer ${ADMIN}`, "Content-Type": "application/json" }, body: JSON.stringify({ runId: scheduled!.runId }) }), f.chunkDeps);
    assert.equal(registration.status, 201);
    const row = f.db.prepare("SELECT * FROM capture_attempts").get()!;
    assert.equal(row.organization_id, "org"); assert.equal(row.meeting_id, "cal_event"); assert.notEqual(row.run_id, row.meeting_id);
    assert.equal(row.format, "chunked-v1"); assert.equal(row.schedule_id, scheduled!.id);
    await assert.rejects(controlCapture(f.env, "other", "cal_event", "activate", { admitted_by_operator: true, recording_permission_confirmed: true }));
    await assert.rejects(controlCapture(f.env, "org", "cal_event", "activate", { admitted_by_operator: true }));
    await controlCapture(f.env, "org", "cal_event", "activate", { admitted_by_operator: true, recording_permission_confirmed: true });
    assert.equal(f.calls.at(-1), "/internal/schedules/activate");
    await cancelCapture(f.env, "org", "cal_event");
    assert.equal(f.calls.at(-1), "/internal/schedules/stop");
    assert.equal(await f.chunkDeps.repository.scheduledIdentity!(row.run_id as string), null);
    const cancelled = await handleChunkIngestion(new Request("https://pipeline/internal/chunked-capture-attempts", { method: "POST", headers: { Authorization: `Bearer ${ADMIN}`, "Content-Type": "application/json" }, body: JSON.stringify({ runId: row.run_id }) }), f.chunkDeps);
    assert.equal(cancelled.status, 409);
    const attempt = f.db.prepare("SELECT * FROM capture_attempts").get()!;
    const authorized = await f.chunkDeps.repository.authorize(attempt.run_id as string, attempt.token_hash as string);
    assert.equal(authorized, null);
  } finally { f.db.close(); }
});
test("event, invitation, policy, and credential changes invalidate queued work before browser dispatch", async () => {
  for (const change of ["UPDATE calendar_events SET start_time = '2099-01-01T00:00:00Z'", "UPDATE calendar_events SET meet_url = 'https://meet.google.com/xxx-yyyy-zzz'", "UPDATE calendar_events SET status = 'cancelled'", "UPDATE calendar_events SET attendees_json = '[]'", "UPDATE capture_policies SET enabled = 0", "UPDATE oauth_connections SET version = 'v2'", "DELETE FROM oauth_connections"]) {
    const f = fixture(); try { await f.enable(); await scheduleCapture(f.env, "org", "cal_event"); f.db.exec(change); await dispatchCaptures(f.env); assert.equal(f.calls.length, 0, change); assert.equal((await getCaptureSchedule(f.env, "org", "cal_event"))?.status, "invalidated"); } finally { f.db.close(); }
  }
});
test("scoped registration rejects body-only tenant claims and admin token on scoped endpoint", async () => {
  const f = fixture(); try {
    const body = { runId: crypto.randomUUID(), organizationId: "other", meetingId: "cal_event", generation: 1, scheduleId: "invented" };
    for (const [token, expected] of [[SCHEDULER, 409], [ADMIN, 401]] as const) {
      const response = await handleIngestion(new Request("https://pipeline/internal/capture-attempts/scoped", { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(body) }), f.deps);
      assert.equal(response.status, expected);
    }
    assert.equal(f.db.prepare("SELECT count(*) n FROM capture_attempts").get()!.n, 0);
  } finally { f.db.close(); }
});
test("ambiguous starts are never retried and reserve the single pilot slot", async () => {
  const f = fixture(); try {
    await f.enable(); await scheduleCapture(f.env, "org", "cal_event"); let starts = 0;
    f.env.CAPTURE_RUNNER = { async fetch() { starts++; throw new Error("lost response"); } };
    await dispatchCaptures(f.env); await dispatchCaptures(f.env);
    assert.equal(starts, 1); assert.equal((await getCaptureSchedule(f.env, "org", "cal_event"))?.status, "unknown");
  } finally { f.db.close(); }
});
test("rescheduled generation two uploads into its trusted Calendar meeting and completion releases the pilot", async () => {
  const f = fixture(); try {
    await f.enable(); await scheduleCapture(f.env, "org", "cal_event"); await dispatchCaptures(f.env);
    await cancelCapture(f.env, "org", "cal_event");
    await scheduleCapture(f.env, "org", "cal_event"); await dispatchCaptures(f.env);
    const current = await getCaptureSchedule(f.env, "org", "cal_event"); assert.equal(current?.generation, 2);
    const registration = await handleIngestion(new Request("https://pipeline/internal/capture-attempts", { method: "POST", headers: { Authorization: `Bearer ${ADMIN}`, "Content-Type": "application/json" }, body: JSON.stringify({ runId: current!.runId }) }), f.deps);
    assert.equal(registration.status, 201);
    const capability = await registration.json() as { token: string; uploadPath: string };
    const bytes = new Uint8Array(48), view = new DataView(bytes.buffer), enc = new TextEncoder();
    bytes.set(enc.encode("RIFF")); view.setUint32(4, 40, true); bytes.set(enc.encode("WAVEfmt "), 8);
    view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true); view.setUint32(24, 16000, true); view.setUint32(28, 32000, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true); bytes.set(enc.encode("data"), 36); view.setUint32(40, 4, true);
    const keys: string[] = []; f.deps.storage = { async put(key) { keys.push(key); } };
    const response = await handleIngestion(new Request(`https://pipeline${capability.uploadPath}`, { method: "PUT", headers: { Authorization: `Bearer ${capability.token}`, "Content-Type": "audio/wav" }, body: bytes }), f.deps);
    assert.equal(response.status, 202);
    assert.deepEqual(keys, ["organizations/org/meetings/cal_event/generations/2/audio"]);
    const job = f.db.prepare("SELECT organization_id,meeting_id,generation FROM meeting_jobs").get()!;
    assert.deepEqual({ ...job }, { organization_id: "org", meeting_id: "cal_event", generation: 2 });
    assert.equal(f.db.prepare("SELECT meeting_id FROM processing_outbox").get()!.meeting_id, "cal_event");
    await dispatchCaptures(f.env); assert.equal((await getCaptureSchedule(f.env, "org", "cal_event"))?.status, "completed");
  } finally { f.db.close(); }
});
test("scheduled chunked uploads accept completion and replay it as duplicate after the schedule completes", async () => {
  const f = fixture(); try {
    await f.enable(); await scheduleCapture(f.env, "org", "cal_event"); await dispatchCaptures(f.env);
    const runId = (await getCaptureSchedule(f.env, "org", "cal_event"))!.runId!;
    const registration = await handleChunkIngestion(new Request("https://pipeline/internal/chunked-capture-attempts", { method: "POST", headers: { Authorization: `Bearer ${ADMIN}`, "Content-Type": "application/json" }, body: JSON.stringify({ runId }) }), f.chunkDeps);
    assert.equal(registration.status, 201);
    const capability = await registration.json() as { token: string; uploadPath: string };
    const bytes = new Uint8Array(48), view = new DataView(bytes.buffer), enc = new TextEncoder();
    bytes.set(enc.encode("RIFF")); view.setUint32(4, 40, true); bytes.set(enc.encode("WAVEfmt "), 8);
    view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true); view.setUint32(24, 16000, true); view.setUint32(28, 32000, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true); bytes.set(enc.encode("data"), 36); view.setUint32(40, 4, true);
    const digest = Buffer.from(await crypto.subtle.digest("SHA-256", bytes)).toString("hex");
    const keys: string[] = []; f.chunkDeps.storage = { async put(key) { keys.push(key); } };
    const chunk = await handleChunkIngestion(new Request(`https://pipeline${capability.uploadPath}/chunks/0`, { method: "PUT", headers: { Authorization: `Bearer ${capability.token}`, "Content-Type": "audio/wav", "X-Capture-Start-Sample": "0", "X-Capture-SHA256": digest }, body: bytes }), f.chunkDeps);
    assert.equal(chunk.status, 202);
    const manifest = { version: 1, runId, format: { encoding: "pcm_s16le", sampleRate: 16000, channels: 1 }, totalSamples: 2, chunks: [{ seq: 0, startSample: 0, sampleCount: 2, wavBytes: 48, sha256: digest }] };
    const post = (body: unknown) => handleChunkIngestion(new Request(`https://pipeline${capability.uploadPath}/complete`, { method: "POST", headers: { Authorization: `Bearer ${capability.token}`, "Content-Type": "application/json" }, body: JSON.stringify(body) }), f.chunkDeps);
    assert.equal(await post(manifest).then(r => r.status), 202);
    assert.deepEqual(keys, [`organizations/org/meetings/cal_event/generations/1/audio/chunks/0.wav`, `organizations/org/meetings/cal_event/generations/1/audio/manifest.json`]);
    await dispatchCaptures(f.env);
    assert.equal((await getCaptureSchedule(f.env, "org", "cal_event"))?.status, "completed");
    const replay = await post(manifest).then(r => r.status);
    assert.equal(replay, 202);
  } finally { f.db.close(); }
});
test("migration preserves populated legacy attempts and outbox foreign keys", () => {
  const db = new DatabaseSync(":memory:"); try {
    const directory = new URL("../../pipeline/migrations/", import.meta.url);
    const names = readdirSync(directory).filter(name => name.endsWith(".sql")).sort();
    const applyMigration = db.exec.bind(db);
    for (const name of names.filter(name => name < "0008_")) applyMigration(readFileSync(new URL(name, directory), "utf8"));
    const run = crypto.randomUUID();
    db.prepare("INSERT INTO capture_attempts (run_id,organization_id,meeting_id,generation,token_hash,expires_at,max_bytes) VALUES (?,'legacy',?,1,?,9999999999999,20971520)").run(run, run, "a".repeat(64));
    db.prepare("INSERT INTO processing_outbox (run_id,organization_id,meeting_id,generation,created_at) VALUES (?,'legacy',?,1,1)").run(run, run);
    db.exec(readFileSync(new URL("0008_capture_scheduling.sql", directory), "utf8"));
    assert.equal(db.prepare("SELECT meeting_id FROM capture_attempts").get()!.meeting_id, run);
    assert.equal(db.prepare("SELECT run_id FROM processing_outbox").get()!.run_id, run);
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  } finally { db.close(); }
});
