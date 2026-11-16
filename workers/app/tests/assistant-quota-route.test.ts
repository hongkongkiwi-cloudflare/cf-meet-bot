import assert from "node:assert/strict";
import test from "node:test";
import type { TestContext } from "node:test";
import { DatabaseSync } from "node:sqlite";
import type { SQLInputValue } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import worker from "../src/index.ts";
import type { AuthSession } from "../src/auth.ts";
import type { AssistantServiceEvent } from "../src/assistant-service.ts";
import { getOperationalHealth, saveUsageLimits } from "../src/operations.ts";
import { hash } from "../src/runtime.ts";
import type { Database, Env, Statement } from "../src/runtime.ts";

const NOW = Date.parse("2031-01-15T12:00:00Z");
const RUN = "11111111-1111-4111-8111-111111111111";
const OTHER_RUN = "22222222-2222-4222-8222-222222222222";
const TOKEN = "s".repeat(43);
const CSRF = "fixture-private-csrf";
const ANSWER = "The recorded decision was February 3.";
const assistant = { notesEnabled: false, liveEnabled: true, livePrompt: "Answer explicit questions using recorded evidence.", audience: "private", toolNames: [] };
const event = (eventId: string): AssistantServiceEvent => ({ runId: RUN, eventId, question: "What launch date did we agree?", transport: "private_web" });

async function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  let networkCalls = 0, runnerCalls = 0;
  t.mock.method(globalThis, "fetch", async () => { networkCalls++; assert.fail("Assistant quota route fixtures must not contact a provider"); });
  t.after(() => { assert.equal(networkCalls, 0); assert.equal(runnerCalls, 0); });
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
  sqlite.exec(`INSERT INTO users VALUES ('owner','owner-sub','owner@example.test',1);
    INSERT INTO organizations (id,name) VALUES ('org','Fixture workspace'),('other','Other workspace');
    INSERT INTO memberships VALUES ('org','owner','owner');`);
  const tokenHash = await hash(TOKEN);
  sqlite.prepare("INSERT INTO sessions (token_hash,user_id,organization_id,csrf_token,expires_at) VALUES (?,'owner','org',?,?)").run(tokenHash, CSRF, NOW + 86_400_000);
  const auth: AuthSession = { userId: "owner", organizationId: "org", role: "owner", tokenHash, email: "owner@example.test", organizationName: "Fixture workspace", csrfToken: CSRF };
  const objects = new Map<string, string>();
  const reads: string[] = [];
  const aiCalls: Array<{ model: string; input: Record<string, unknown> }> = [];
  let answer = async (): Promise<unknown> => ({ response: ANSWER });
  let onRead = async () => {};
  const env: Env = {
    JOBS: db,
    ARTIFACTS: { async get(key) {
      reads.push(key); await onRead();
      const text = objects.get(key);
      return text === undefined ? null : { size: new TextEncoder().encode(text).byteLength, async arrayBuffer() { return new TextEncoder().encode(text).buffer; } };
    } },
    AI: { async run(model, input) { aiCalls.push({ model, input: structuredClone(input) }); return answer(); } },
    CAPTURE_RUNNER: { async fetch() { runnerCalls++; return assert.fail("Private assistant requests must not send capture or public chat commands"); } },
    APP_ORIGIN: "https://app.example.test", GOOGLE_CLIENT_ID: "fixture-google", GOOGLE_CLIENT_SECRET: "fixture-google-secret",
    LINEAR_CLIENT_ID: "fixture-linear", LINEAR_CLIENT_SECRET: "fixture-linear-secret", TOKEN_ENCRYPTION_KEY: btoa("k".repeat(32)),
  };
  for (const org of ["org", "other"]) {
    sqlite.prepare("INSERT INTO oauth_connections (organization_id,provider,encrypted_tokens,version) VALUES (?,'google','fixture-unused','google-v1')").run(org);
    sqlite.prepare("INSERT INTO capture_policies (organization_id,enabled,bot_email,consent_acknowledged) VALUES (?,1,'bot@example.test',1)").run(org);
    sqlite.prepare("INSERT INTO assistant_workspace_settings (organization_id,settings_json) VALUES (?,?)").run(org, JSON.stringify(assistant));
  }
  function meeting(id = "meeting", org = "org", runId = RUN) {
    const start = "2031-01-15T11:30:00Z", end = "2031-01-15T13:00:00Z", meet = "https://meet.google.com/abc-defg-hij";
    sqlite.prepare(`INSERT INTO calendar_events (organization_id,id,google_event_id,title,start_time,end_time,meet_url,status,synced_at,connection_version,capture_enabled,capture_revision)
      VALUES (?,?,?,?,?,?,?,'confirmed',?,'google-v1',1,1)`).run(org, id, id, "Launch discussion", start, end, meet, NOW);
    const scheduleId = `${org}_${id}`;
    sqlite.prepare(`INSERT INTO capture_schedules (id,organization_id,meeting_id,revision,policy_revision,connection_version,event_start,meet_url,due_at,status,run_id,generation,created_at,dispatched_at)
      VALUES (?,?,?,1,1,'google-v1',?,?,?,'dispatched',?,1,?,?)`).run(scheduleId, org, id, start, meet, NOW - 1800_000, runId, NOW - 1800_000, NOW - 1800_000);
    sqlite.prepare("INSERT INTO capture_run_bindings VALUES (?,?,?,1,?)").run(runId, org, id, scheduleId);
    const prefix = `organizations/${org}/meetings/${id}/generations/1/`;
    sqlite.prepare("INSERT INTO meeting_heads VALUES (?,?,1,0)").run(org, id);
    sqlite.prepare(`INSERT INTO meeting_jobs (organization_id,meeting_id,generation,state,audio_key,transcript_key,summary_key,created_at,results_expires_at)
      VALUES (?,?,1,'ready',?,?,?,?,?)`).run(org, id, `${prefix}audio`, `${prefix}transcript.json`, `${prefix}summary.json`, NOW - 1800_000, NOW + 86_400_000);
    objects.set(`${prefix}transcript.json`, JSON.stringify({ segments: [{ id: "s1", startMs: 0, endMs: 1000, text: "We agreed to launch on February 3.", speaker: "Alice" }] }));
    objects.set(`${prefix}summary.json`, JSON.stringify({ overview: "Launch decision", decisions: [{ text: "Launch February 3", evidence: ["s1"] }], actions: [] }));
  }
  meeting();
  const headers = { cookie: `__Host-session=${TOKEN}`, origin: env.APP_ORIGIN, "x-csrf-token": CSRF, "content-type": "application/json" };
  async function post(body: unknown, id = "meeting", requestHeaders: HeadersInit = headers) {
    const response = await worker.fetch(new Request(`${env.APP_ORIGIN}/api/meetings/${id}/assistant`, { method: "POST", headers: requestHeaders, body: JSON.stringify(body) }), env);
    return { status: response.status, body: await response.json() };
  }
  return { sqlite, env, auth, headers, aiCalls, reads, meeting, post,
    async used() { return (await getOperationalHealth(env, auth)).used.assistant_requests; },
    answer(fn: typeof answer) { answer = fn; }, onRead(fn: typeof onRead) { onRead = fn; },
  };
}

test("assistant HTTP validation, tenant scope and inactive-run rejection consume no quota", async t => {
  const f = await fixture(t);
  f.meeting("foreign", "other", OTHER_RUN);
  const { runId: _runId, ...missingRun } = event("missing_run");
  const cases = [
    { name: "empty question", body: { ...event("empty_question"), question: "" }, expected: 400 },
    { name: "missing run", body: missingRun, expected: 400 },
    { name: "invalid run", body: { ...event("invalid_run"), runId: "not-a-run" }, expected: 400 },
    { name: "unbound run", body: { ...event("unbound_run"), runId: OTHER_RUN }, expected: 409 },
    { name: "foreign meeting", body: { ...event("foreign"), runId: OTHER_RUN }, id: "foreign", expected: 404 },
  ];
  const usage: Array<{ name: string; used: number }> = [];
  for (const item of cases) {
    const response = await f.post(item.body, item.id);
    assert.equal(response.status, item.expected, item.name);
    usage.push({ name: item.name, used: await f.used() });
  }
  f.sqlite.exec("UPDATE capture_schedules SET status = 'cancelled' WHERE organization_id = 'org'");
  assert.equal((await f.post(event("inactive_run"))).status, 409);
  usage.push({ name: "inactive run", used: await f.used() });
  assert.equal((await f.post(event("bad_csrf"), "meeting", { ...f.headers, "x-csrf-token": "wrong" })).status, 403);
  usage.push({ name: "invalid CSRF", used: await f.used() });
  f.sqlite.exec("DELETE FROM memberships WHERE organization_id = 'org' AND user_id = 'owner'");
  assert.equal((await f.post(event("revoked_membership"))).status, 401);
  f.sqlite.exec("INSERT INTO memberships VALUES ('org','owner','owner')");
  usage.push({ name: "revoked session membership", used: await f.used() });
  assert.equal(f.aiCalls.length, 0); assert.equal(f.reads.length, 0);
  assert.deepEqual(usage, usage.map(item => ({ ...item, used: 0 })), "Rejections before inference must not consume assistant quota");
});

test("assistant HTTP live-off and authority changes during context loading consume no quota", async t => {
  const f = await fixture(t);
  f.sqlite.prepare("UPDATE assistant_workspace_settings SET settings_json = ?, version = version + 1 WHERE organization_id = 'org'").run(JSON.stringify({ ...assistant, liveEnabled: false }));
  assert.deepEqual(await f.post(event("live_off")), { status: 200, body: { status: "ignored" } });
  assert.equal(f.reads.length, 0); assert.equal(f.aiCalls.length, 0);
  const liveOffUsed = await f.used();
  f.sqlite.prepare("UPDATE assistant_workspace_settings SET settings_json = ?, version = version + 1 WHERE organization_id = 'org'").run(JSON.stringify(assistant));
  f.onRead(async () => { f.sqlite.exec("UPDATE capture_schedules SET status = 'cancelled' WHERE organization_id = 'org'"); });
  assert.deepEqual(await f.post(event("revoked_during_context")), { status: 200, body: { status: "blocked" } });
  assert.ok(f.reads.length > 0, "The eligible request must reach recording context loading before authority changes");
  assert.equal(f.aiCalls.length, 0);
  assert.deepEqual({ liveOffUsed, afterContextRevocation: await f.used() }, { liveOffUsed: 0, afterContextRevocation: 0 });
});

test("assistant HTTP replies and ambiguous model failures each charge once across duplicate policy versions", async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.post(event("replied")), { status: 200, body: { status: "replied", reply: ANSWER } });
  assert.equal(f.aiCalls.length, 1); assert.equal(await f.used(), 1);
  assert.ok(f.reads.includes("organizations/org/meetings/meeting/generations/1/transcript.json"));
  assert.ok(f.reads.includes("organizations/org/meetings/meeting/generations/1/summary.json"));
  assert.deepEqual(await f.post(event("replied")), { status: 200, body: { status: "ignored" } });
  f.sqlite.exec("UPDATE assistant_workspace_settings SET version = version + 1 WHERE organization_id = 'org'");
  assert.deepEqual(await f.post(event("replied")), { status: 200, body: { status: "ignored" } });
  assert.equal(f.aiCalls.length, 1); assert.equal(await f.used(), 1);
  f.answer(async () => { throw new Error("Fixture ambiguous model failure"); });
  assert.deepEqual(await f.post(event("failed_model")), { status: 200, body: { status: "failed" } });
  assert.equal(f.aiCalls.length, 2); assert.equal(await f.used(), 2);
  t.mock.timers.tick(600_000);
  f.sqlite.exec("UPDATE assistant_workspace_settings SET version = version + 1 WHERE organization_id = 'org'");
  f.answer(async () => ({ response: ANSWER }));
  assert.deepEqual(await f.post(event("failed_model")), { status: 200, body: { status: "ignored" } });
  assert.equal(f.aiCalls.length, 2); assert.equal(await f.used(), 2);
});

test("assistant HTTP zero quota rejects an otherwise eligible request before AI", async t => {
  const f = await fixture(t);
  const health = await getOperationalHealth(f.env, f.auth);
  await saveUsageLimits(f.env, f.auth, { ...health.limits, assistant_requests: 0 });
  assert.deepEqual(await f.post(event("quota_exhausted")), { status: 429, body: { error: "Usage limit exceeded" } });
  assert.equal(f.aiCalls.length, 0); assert.equal(await f.used(), 0);
});
