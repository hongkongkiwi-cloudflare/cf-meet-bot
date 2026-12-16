import assert from "node:assert/strict";
import test from "node:test";
import type { TestContext } from "node:test";
import { DatabaseSync } from "node:sqlite";
import type { SQLInputValue } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { getAuditEvents, getFailedJobs, getOperationalHealth, recordAudit, reserveUsage, saveUsageLimits, settleUsage } from "../src/operations.ts";
import type { UsageKind, UsageLimits, UsageRequest } from "../src/operations.ts";
import type { AuthSession } from "../src/auth.ts";
import { HttpError } from "../src/runtime.ts";
import type { Database, Env, Statement } from "../src/runtime.ts";

const NOW = Date.parse("2031-01-31T23:59:30Z");
const DEFAULTS: UsageLimits = { capture_seconds: 360000, transcription_seconds: 360000, summary_requests: 1000, assistant_requests: 1000 };
const KINDS = Object.keys(DEFAULTS) as UsageKind[];
const auth: AuthSession = { userId: "owner", organizationId: "org", role: "owner", tokenHash: "fixture-private-session", email: "owner@example.test", organizationName: "Fixture workspace", csrfToken: "fixture-private-csrf" };
const member: AuthSession = { ...auth, userId: "member", role: "member" };
const other: AuthSession = { ...auth, organizationId: "other" };
const http = (status: number) => (error: unknown) => error instanceof HttpError && error.status === status;
const request = (operationId: string, units = 1, kind: UsageKind = "capture_seconds"): UsageRequest => ({ operationId, units, kind });

function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  t.mock.method(globalThis, "fetch", async () => assert.fail("Operations must not contact a provider"));
  const sqlite = new DatabaseSync(":memory:");
  t.after(() => sqlite.close());
  const migrations = new URL("../../pipeline/migrations/", import.meta.url);
  for (const name of readdirSync(migrations).filter(name => name.endsWith(".sql")).sort()) sqlite.exec(readFileSync(new URL(name, migrations), "utf8"));
  class Query implements Statement {
    readonly sql: string;
    values: SQLInputValue[] = [];
    constructor(sql: string) { this.sql = sql; }
    bind(...values: unknown[]) { this.values = values as SQLInputValue[]; return this; }
    async first<T>() { return (sqlite.prepare(this.sql).get(...this.values) ?? null) as T | null; }
    async all<T>() { return { results: sqlite.prepare(this.sql).all(...this.values) as T[] }; }
    execute() { return { meta: { changes: Number(sqlite.prepare(this.sql).run(...this.values).changes) } }; }
    async run() { return this.execute(); }
  }
  const db: Database = { prepare: sql => new Query(sql), async batch(queries) {
    sqlite.exec("BEGIN");
    try { const results = queries.map(query => (query as Query).execute()); sqlite.exec("COMMIT"); return results; }
    catch (error) { sqlite.exec("ROLLBACK"); throw error; }
  } };
  sqlite.exec(`INSERT INTO users VALUES ('owner','owner-sub','owner@example.test',1),('member','member-sub','member@example.test',1);
    INSERT INTO organizations (id,name) VALUES ('org','Fixture workspace'),('other','Other workspace');
    INSERT INTO memberships VALUES ('org','owner','owner'),('org','member','member'),('other','owner','owner');`);
  const env: Env = {
    JOBS: db, ARTIFACTS: { async get() { return assert.fail("Operational metadata must not read meeting content"); } },
    AI: { async run() { return assert.fail("Operations must not invoke inference"); } },
    APP_ORIGIN: "https://app.example.test", GOOGLE_CLIENT_ID: "fixture", GOOGLE_CLIENT_SECRET: "fixture-google-secret",
    LINEAR_CLIENT_ID: "fixture", LINEAR_CLIENT_SECRET: "fixture-linear-secret", TOKEN_ENCRYPTION_KEY: btoa("k".repeat(32)),
  };
  function job(org: string, id: string, generation: number, state: "pending" | "transcribed" | "ready", head = true, tombstoned = 0, failed = false) {
    if (head) sqlite.prepare("INSERT INTO meeting_heads VALUES (?,?,?,?)").run(org, id, generation, tombstoned);
    const prefix = `organizations/${org}/meetings/${id}/generations/${generation}/`;
    sqlite.prepare(`INSERT INTO meeting_jobs (organization_id,meeting_id,generation,state,tombstoned,audio_key,transcript_key,summary_key,created_at)
      VALUES (?,?,?,?,?,?,?,?,?)`).run(org, id, generation, state, tombstoned, `${prefix}audio`, state === "pending" ? null : `${prefix}transcript.json`, state === "ready" ? `${prefix}summary.json` : null, NOW);
    if (failed) sqlite.prepare("INSERT INTO processing_failures VALUES (?,?,?,'processing_exhausted',5,?)").run(org, id, generation, NOW);
  }
  function deletion(org: string, id: string, status: "stop_pending" | "cleaning" | "deleted") {
    sqlite.prepare("INSERT INTO deleted_meetings VALUES (?,?,?)").run(org, id, NOW);
    sqlite.prepare("INSERT INTO delete_jobs (organization_id,meeting_id,status,next_attempt_at,reconcile_until,requested_at,deleted_at) VALUES (?,?,?,?,?,?,?)")
      .run(org, id, status, NOW, NOW + 86400000, NOW, status === "deleted" ? NOW : null);
  }
  return { sqlite, env, job, deletion };
}

test("operations use current database membership and only current owners or admins configure limits", async t => {
  const f = fixture(t);
  assert.deepEqual(await reserveUsage(f.env, { ...member, role: "owner" }, request("member-work")), { status: "reserved", remaining: DEFAULTS.capture_seconds - 1 });
  await assert.rejects(saveUsageLimits(f.env, { ...member, role: "owner" }, DEFAULTS), http(403));
  f.sqlite.exec("UPDATE memberships SET role = 'admin' WHERE organization_id = 'org' AND user_id = 'member'");
  const limits = { ...DEFAULTS, assistant_requests: 0 };
  assert.deepEqual(await saveUsageLimits(f.env, member, limits), limits);
  assert.deepEqual((await getOperationalHealth(f.env, member)).limits, limits);
  f.sqlite.exec("DELETE FROM memberships WHERE organization_id = 'org' AND user_id = 'member'");
  for (const denied of [member, { ...member, organizationId: "other", role: "owner" as const }]) {
    await assert.rejects(reserveUsage(f.env, denied, request("denied")), http(403));
    await assert.rejects(settleUsage(f.env, denied, "member-work", { outcome: "released" }), http(403));
    await assert.rejects(saveUsageLimits(f.env, denied, DEFAULTS), http(403));
    await assert.rejects(recordAudit(f.env, denied, { action: "settings_changed" }), http(403));
    await assert.rejects(getOperationalHealth(f.env, denied), http(403));
  }
  assert.equal((await getOperationalHealth(f.env, auth)).used.capture_seconds, 1);
});

test("workspace usage and health isolate tenants and count only current live jobs and incomplete deletions", async t => {
  const f = fixture(t);
  await reserveUsage(f.env, auth, request("shared-operation", 3));
  await reserveUsage(f.env, other, request("shared-operation", 7));
  await settleUsage(f.env, other, "shared-operation", { outcome: "released" });
  f.job("org", "private-pending", 1, "pending");
  f.job("org", "private-transcribed", 1, "transcribed");
  f.job("org", "private-exhausted", 1, "pending", true, 0, true);
  f.job("org", "private-ready", 1, "ready", true, 0, true);
  f.job("org", "private-replaced", 2, "ready");
  f.job("org", "private-replaced", 1, "pending", false, 0, true);
  f.job("org", "private-tombstoned", 1, "pending", true, 1, true);
  f.job("org", "private-deleting", 1, "pending", true, 0, true);
  f.deletion("org", "private-deleting", "stop_pending");
  f.deletion("org", "private-cleaning", "cleaning");
  f.deletion("org", "private-deleted", "deleted");
  f.job("other", "foreign-pending", 1, "pending", true, 0, true);
  f.deletion("other", "foreign-cleaning", "cleaning");
  const health = await getOperationalHealth(f.env, member);
  assert.deepEqual(health, { limits: DEFAULTS, used: { capture_seconds: 3, transcription_seconds: 0, summary_requests: 0, assistant_requests: 0 }, pendingJobs: 3, failedJobs: 1, pendingDeletions: 2 });
  assert.deepEqual(await getOperationalHealth(f.env, other), { limits: DEFAULTS, used: { capture_seconds: 0, transcription_seconds: 0, summary_requests: 0, assistant_requests: 0 }, pendingJobs: 1, failedJobs: 1, pendingDeletions: 1 });
  assert.ok(!JSON.stringify(health).includes("private-"));
  assert.ok(!JSON.stringify(health).includes("organizations/"));
});

test("concurrent duplicates charge once, changed identity conflicts, and competing reservations cannot exceed the limit", async t => {
  const f = fixture(t);
  await saveUsageLimits(f.env, auth, { ...DEFAULTS, capture_seconds: 5 });
  const duplicates = await Promise.all(Array.from({ length: 8 }, () => reserveUsage(f.env, member, request("same-operation", 3))));
  assert.equal(duplicates.filter(result => result.status === "reserved").length, 1);
  assert.equal(duplicates.filter(result => result.status === "duplicate").length, 7);
  assert.ok(duplicates.every(result => result.remaining === 2));
  await assert.rejects(reserveUsage(f.env, member, request("same-operation", 4)), http(409));
  await assert.rejects(reserveUsage(f.env, member, request("same-operation", 3, "summary_requests")), http(409));
  const contenders = await Promise.allSettled([reserveUsage(f.env, member, request("contender-a", 2)), reserveUsage(f.env, member, request("contender-b", 2))]);
  assert.equal(contenders.filter(result => result.status === "fulfilled").length, 1);
  const rejected = contenders.filter(result => result.status === "rejected");
  assert.equal(rejected.length, 1);
  assert.ok(http(429)(rejected[0].reason));
  assert.equal((await getOperationalHealth(f.env, member)).used.capture_seconds, 5);
  assert.equal((await reserveUsage(f.env, member, request("same-operation", 3))).status, "duplicate");
});

test("positive integer usage obeys conservative defaults, exact policy validation, and UTC monthly reset without replay", async t => {
  const f = fixture(t);
  assert.deepEqual((await getOperationalHealth(f.env, auth)).limits, DEFAULTS);
  for (const units of [0, -1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, "1", null]) {
    await assert.rejects(reserveUsage(f.env, auth, { ...request("invalid"), units } as UsageRequest), http(400));
  }
  for (const input of [{ ...request("invalid"), kind: "tokens" }, request("")]) {
    await assert.rejects(reserveUsage(f.env, auth, input as UsageRequest), http(400));
  }
  for (const limits of [null, {}, { ...DEFAULTS, capture_seconds: -1 }, { ...DEFAULTS, capture_seconds: 0.5 }, { ...DEFAULTS, capture_seconds: 1000000001 }, { ...DEFAULTS, capture_seconds: "1" }, { ...DEFAULTS, tokens: 1 }]) {
    await assert.rejects(saveUsageLimits(f.env, auth, limits as UsageLimits), http(400));
  }
  for (const kind of KINDS) {
    assert.deepEqual(await reserveUsage(f.env, auth, request(`january-${kind}`, DEFAULTS[kind], kind)), { status: "reserved", remaining: 0 });
    await assert.rejects(reserveUsage(f.env, auth, request(`january-extra-${kind}`, 1, kind)), http(429));
  }
  t.mock.timers.tick(60000);
  assert.deepEqual((await getOperationalHealth(f.env, auth)).used, { capture_seconds: 0, transcription_seconds: 0, summary_requests: 0, assistant_requests: 0 });
  for (const kind of KINDS) {
    assert.equal((await reserveUsage(f.env, auth, request(`january-${kind}`, DEFAULTS[kind], kind))).status, "duplicate");
    assert.deepEqual(await reserveUsage(f.env, auth, request(`february-${kind}`, 1, kind)), { status: "reserved", remaining: DEFAULTS[kind] - 1 });
  }
  assert.deepEqual((await getOperationalHealth(f.env, auth)).used, { capture_seconds: 1, transcription_seconds: 1, summary_requests: 1, assistant_requests: 1 });
  await saveUsageLimits(f.env, auth, { ...DEFAULTS, assistant_requests: 0 });
  await assert.rejects(reserveUsage(f.env, auth, request("disabled-assistant", 1, "assistant_requests")), http(429));
});

test("settlement keeps unknown or succeeded work charged and releases only a still-reserved operation once", async t => {
  const f = fixture(t);
  await saveUsageLimits(f.env, auth, { ...DEFAULTS, capture_seconds: 10 });
  for (const operationId of ["ambiguous", "completed", "not-dispatched"]) await reserveUsage(f.env, member, request(operationId, 3));
  await settleUsage(f.env, member, "ambiguous", { outcome: "unknown" });
  await settleUsage(f.env, member, "ambiguous", { outcome: "unknown" });
  await settleUsage(f.env, member, "completed", { outcome: "succeeded" });
  await settleUsage(f.env, member, "completed", { outcome: "succeeded" });
  assert.equal((await getOperationalHealth(f.env, member)).used.capture_seconds, 9);
  for (const operationId of ["ambiguous", "completed"]) await assert.rejects(settleUsage(f.env, member, operationId, { outcome: "released" }), http(409));
  await settleUsage(f.env, member, "not-dispatched", { outcome: "released" });
  await settleUsage(f.env, member, "not-dispatched", { outcome: "released" });
  assert.equal((await getOperationalHealth(f.env, member)).used.capture_seconds, 6);
  assert.deepEqual(await reserveUsage(f.env, member, request("not-dispatched", 3)), { status: "duplicate", remaining: 4 });
  assert.deepEqual(await reserveUsage(f.env, member, request("new-work", 4)), { status: "reserved", remaining: 0 });
  await assert.rejects(reserveUsage(f.env, member, request("over-budget")), http(429));
});

test("audit persists only allowlisted action and identity metadata and rejects content or credential fields", async t => {
  const f = fixture(t);
  const actions = ["capture_scheduled", "capture_cancelled", "meeting_deleted", "settings_changed", "tool_approved", "processing_retried", "notes_revised", "usage_limits_changed"] as const;
  for (const action of actions) await recordAudit(f.env, member, { action, meetingId: "meeting" });
  await recordAudit(f.env, other, { action: "settings_changed" });
  const rows = f.sqlite.prepare("SELECT * FROM audit_events ORDER BY organization_id, action").all();
  assert.equal(rows.length, actions.length + 1);
  for (const row of rows) {
    assert.deepEqual(Object.keys(row).sort(), ["id", "organization_id", "actor_user_id", "meeting_id", "action", "created_at"].sort());
    assert.ok(typeof row.id === "string" && row.id.length > 0);
    assert.equal(row.created_at, NOW);
    assert.equal(row.actor_user_id, row.organization_id === "org" ? "member" : "owner");
    assert.equal(row.meeting_id, row.organization_id === "org" ? "meeting" : null);
  }
  assert.deepEqual(rows.filter(row => row.organization_id === "org").map(row => row.action).sort(), [...actions].sort());
  assert.equal(new Set(rows.map(row => row.id)).size, rows.length);
  for (const input of [
    { action: "unapproved_action" }, { action: "settings_changed", meetingId: "../meeting" },
    { action: "settings_changed", transcript: "fixture-private-transcript" },
    { action: "settings_changed", prompt: "fixture-private-prompt" },
    { action: "settings_changed", token: "fixture-private-token" },
    { action: "settings_changed", organizationId: "other" },
  ]) await assert.rejects(recordAudit(f.env, member, input as Parameters<typeof recordAudit>[2]), http(400));
  assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM audit_events").get()!.n, rows.length);
  const exposed = JSON.stringify({ rows, health: await getOperationalHealth(f.env, member) });
  for (const privateValue of [auth.tokenHash, auth.csrfToken, auth.email, "fixture-private-transcript", "fixture-private-prompt", "fixture-private-token", f.env.GOOGLE_CLIENT_SECRET, f.env.LINEAR_CLIENT_SECRET, f.env.TOKEN_ENCRYPTION_KEY]) {
    assert.ok(!exposed.includes(privateValue), "Audit and health must not persist or expose content or credentials");
  }
});

test("operations failure list and audit trail stay tenant scoped and content free", async t => {
  const f = fixture(t);
  f.job("org", "failed-meeting", 1, "pending", true, 0, true);
  f.job("org", "ready-meeting", 1, "ready", true, 0, true);
  f.job("other", "foreign-failure", 1, "pending", true, 0, true);
  await recordAudit(f.env, member, { action: "processing_retried", meetingId: "failed-meeting" });
  await recordAudit(f.env, other, { action: "notes_revised", meetingId: "foreign-failure" });
  const failures = await getFailedJobs(f.env, member);
  assert.deepEqual(failures.failures.map(item => [item.meetingId, item.generation, item.code, item.attempts, item.title]), [["failed-meeting", 1, "processing_exhausted", 5, null]]);
  assert.equal((await getFailedJobs(f.env, other)).failures[0].meetingId, "foreign-failure");
  const audit = await getAuditEvents(f.env, member);
  assert.equal(audit.events.length, 1);
  assert.equal(audit.events[0].action, "processing_retried");
  assert.equal(audit.events[0].meetingId, "failed-meeting");
  assert.equal(audit.events[0].actorEmail, "member@example.test");
  assert.equal((await getAuditEvents(f.env, other)).events[0].action, "notes_revised");
  for (const privateValue of [auth.tokenHash, auth.csrfToken, "fixture-private"]) assert.ok(!JSON.stringify({ audit, failures }).includes(privateValue));
});
