import assert from "node:assert/strict";
import test from "node:test";
import type { TestContext } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import worker from "../src/index.ts";
import { hash } from "../src/runtime.ts";
import type { Database, Env, Statement } from "../src/runtime.ts";

type Assistant = { notesEnabled: boolean; liveEnabled: boolean; livePrompt: string; audience: "private" | "meeting"; toolNames: string[] };
type Summary = { model: string; prompt: string; language: string };
type Configuration = Summary & { linear: { teamId: string | null; projectId: string | null; assigneeId: string | null; labelIds: string[]; mcpEnabled?: boolean }; assistant: Assistant };
type MeetingConfiguration = { effectiveSettings: Summary & { assistant: Assistant }; overrideSettings: (Partial<Summary> & { assistant?: Partial<Assistant> }) | null };
const NOW = Date.parse("2031-01-15T12:00:00.000Z");
const summary: Summary = { model: "@cf/meta/llama-3.3-70b-instruct-fp8-fast", prompt: "Summarize supported decisions and action items concisely.", language: "English" };
const linear = { teamId: null, projectId: null, assigneeId: null, labelIds: [] };
const assistant: Assistant = { notesEnabled: true, liveEnabled: false, livePrompt: "Answer explicit questions concisely using supported meeting context. Say when the answer is unknown.", audience: "private", toolNames: [] };
const encoded = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;

function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const provider = t.mock.method(globalThis, "fetch", (async () => { assert.fail("Settings must not contact providers"); }) as typeof fetch);
  const sqlite = new DatabaseSync(":memory:");
  t.after(() => { try { assert.equal(provider.mock.callCount(), 0); } finally { sqlite.close(); } });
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
  sqlite.exec("INSERT INTO users VALUES ('u','google-sub','person@example.com',1); INSERT INTO organizations VALUES ('org','Personal','u'); INSERT INTO memberships VALUES ('org','u','owner'); INSERT INTO organizations VALUES ('other','Other',NULL); INSERT INTO memberships VALUES ('other','u','owner')");
  const env: Env = { JOBS: db, ARTIFACTS: { async get() { assert.fail("Settings must not read recording artifacts"); } }, APP_ORIGIN: "https://app.example.com", GOOGLE_CLIENT_ID: "test-google-client", GOOGLE_CLIENT_SECRET: "test-google-secret", LINEAR_CLIENT_ID: "test-linear-client", LINEAR_CLIENT_SECRET: "test-linear-secret", TOKEN_ENCRYPTION_KEY: btoa("k".repeat(32)) };
  return { sqlite, env };
}
type Fixture = ReturnType<typeof fixture>;
async function signed(f: Fixture, org = "org") {
  const token = org.padEnd(43, "s");
  const csrf = `csrf-${org}`;
  await f.env.JOBS.prepare("INSERT INTO sessions VALUES (?, 'u', ?, ?, ?)").bind(await hash(token), org, csrf, NOW + 86_400_000).run();
  return { cookie: `__Host-session=${token}`, origin: f.env.APP_ORIGIN, "x-csrf-token": csrf, "content-type": "application/json" };
}
function event(f: Fixture, id = "meeting", org = "org") {
  f.sqlite.prepare("INSERT INTO calendar_events (organization_id,id,google_event_id,title,start_time,end_time,meet_url,status,synced_at) VALUES (?,?,?,?,?,?,NULL,'confirmed',?)")
    .run(org, id, id, "Meeting", "2031-01-15T13:00:00Z", "2031-01-15T14:00:00Z", NOW);
}
function request(f: Fixture, path: string, headers: HeadersInit = {}, method = "GET", value?: unknown) {
  return worker.fetch(new Request(`${f.env.APP_ORIGIN}${path}`, { method, headers, ...(value === undefined ? {} : { body: JSON.stringify(value) }) }), f.env);
}
async function status(response: Response, expected: number, label: string) {
  assert.equal(response.status, expected, `${label}: ${await response.clone().text()}`);
}
async function configuration(f: Fixture, headers: HeadersInit): Promise<Configuration> {
  const response = await request(f, "/api/overview", headers);
  await status(response, 200, "overview");
  return (await response.json() as { settings: Configuration }).settings;
}
async function meetingConfiguration(f: Fixture, headers: HeadersInit, id = "meeting"): Promise<MeetingConfiguration> {
  const response = await request(f, `/api/meetings/${id}`, headers);
  await status(response, 200, "meeting detail");
  const { effectiveSettings, overrideSettings } = await response.json() as MeetingConfiguration;
  return { effectiveSettings, overrideSettings };
}
async function save(f: Fixture, headers: HeadersInit, value: unknown) {
  await status(await request(f, "/api/settings", headers, "POST", value), 200, "save workspace settings");
}
async function override(f: Fixture, headers: HeadersInit, value: unknown) {
  const response = await request(f, "/api/meetings/meeting/settings", headers, "PUT", value);
  await status(response, 200, "save meeting overrides");
  const returned = await response.json();
  const persisted = await meetingConfiguration(f, headers);
  assert.deepEqual(persisted, returned);
  return persisted;
}
function assertSummary(value: Summary, expected: Summary = summary) {
  assert.deepEqual({ model: value.model, prompt: value.prompt, language: value.language }, expected);
}
function promptAtBudget(bytes: number) {
  const available = bytes - encoded({ ...assistant, livePrompt: "" });
  return "界".repeat(Math.floor(available / 3)) + "p".repeat(available % 3);
}

test("assistant settings persist independent notes/live modes with safe defaults and legacy summary compatibility", async t => {
  const f = fixture(t); const headers = await signed(f);
  const initial = await configuration(f, headers);
  await save(f, headers, { ...summary, linear, assistant });
  assert.deepEqual((await configuration(f, headers)).assistant, assistant);
  assert.ok(initial.assistant && typeof initial.assistant.livePrompt === "string");
  assert.ok(initial.assistant.livePrompt.trim().length > 0 && initial.assistant.livePrompt.length <= 8000);
  assert.notEqual(initial.assistant.livePrompt, summary.prompt);
  assert.ok(encoded(initial.assistant) <= 12_000);
  assert.deepEqual(initial.assistant, { notesEnabled: true, liveEnabled: false, livePrompt: initial.assistant.livePrompt, audience: "private", toolNames: [] });
  for (const [notesEnabled, liveEnabled] of [[true, false], [true, true], [false, true], [false, false]]) {
    const expected = { ...assistant, notesEnabled, liveEnabled, audience: "meeting" as const };
    await save(f, headers, { ...summary, linear, assistant: expected });
    const persisted = await configuration(f, headers);
    assert.deepEqual(persisted.assistant, expected, `notes=${notesEnabled}, live=${liveEnabled}`);
    assertSummary(persisted);
    assert.deepEqual(persisted.linear, { ...linear, mcpEnabled: false });
  }
  const beforeLegacySave = (await configuration(f, headers)).assistant;
  const changedSummary = { ...summary, prompt: "List only evidenced decisions.", language: "French" };
  await save(f, headers, { ...changedSummary, linear });
  const legacy = await configuration(f, headers);
  assertSummary(legacy, changedSummary);
  assert.deepEqual(legacy.assistant, beforeLegacySave, "legacy summary writes preserve configured assistant preferences");
  const otherHeaders = await signed(f, "other");
  await save(f, otherHeaders, { ...summary, linear });
  assert.deepEqual((await configuration(f, otherHeaders)).assistant, initial.assistant, "first legacy save retains safe defaults");
});

test("meeting assistant overrides inherit per field, survive workspace changes, and reset without changing summary overrides", async t => {
  const f = fixture(t); const headers = await signed(f); event(f); event(f, "inherited");
  await save(f, headers, { ...summary, linear, assistant });
  assert.deepEqual((await meetingConfiguration(f, headers)).effectiveSettings.assistant, assistant);
  const meetingPrompt = "Answer only questions about this meeting, citing available context.";
  let result = await override(f, headers, { prompt: "Summarize this meeting's decisions.", language: "French", assistant: { notesEnabled: false, livePrompt: meetingPrompt } });
  assert.deepEqual(result.effectiveSettings.assistant, { ...assistant, notesEnabled: false, livePrompt: meetingPrompt });
  assert.deepEqual(result.overrideSettings?.assistant, { notesEnabled: false, livePrompt: meetingPrompt });
  const changed = { ...assistant, liveEnabled: true, livePrompt: "Use the updated workspace question-answering instructions.", audience: "meeting" as const };
  await save(f, headers, { ...summary, linear, assistant: changed });
  result = await meetingConfiguration(f, headers);
  assert.deepEqual(result.effectiveSettings.assistant, { ...changed, notesEnabled: false, livePrompt: meetingPrompt });
  assert.deepEqual((await meetingConfiguration(f, headers, "inherited")).effectiveSettings.assistant, changed);
  result = await override(f, headers, { assistant: { liveEnabled: false, audience: "private" } });
  assert.deepEqual(result.effectiveSettings.assistant, { ...changed, notesEnabled: false, liveEnabled: false, livePrompt: meetingPrompt, audience: "private" });
  assert.deepEqual(result.overrideSettings?.assistant, { notesEnabled: false, liveEnabled: false, livePrompt: meetingPrompt, audience: "private" });
  result = await override(f, headers, { assistant: { notesEnabled: null, liveEnabled: null, livePrompt: null } });
  assert.deepEqual(result.effectiveSettings.assistant, { ...changed, audience: "private" });
  assert.deepEqual(result.overrideSettings?.assistant, { audience: "private" });
  result = await override(f, headers, { assistant: null });
  assert.deepEqual(result.effectiveSettings.assistant, changed);
  assert.deepEqual(result.overrideSettings?.assistant ?? {}, {});
  assertSummary(result.effectiveSettings, { ...summary, prompt: "Summarize this meeting's decisions.", language: "French" });
  assert.equal(result.overrideSettings?.language, "French");
  assert.equal(result.overrideSettings?.prompt, "Summarize this meeting's decisions.");
  assert.deepEqual((await configuration(f, headers)).assistant, changed);
});

test("assistant schema and prompt bounds are exact, independently budgeted, and reject unapproved tools without partial saves", async t => {
  const f = fixture(t); const headers = await signed(f); event(f);
  const longSummary = { ...summary, prompt: "s".repeat(8000) };
  for (const livePrompt of ["q", "p".repeat(8000), promptAtBudget(12_000)]) {
    const expected = { ...assistant, livePrompt };
    await save(f, headers, { ...longSummary, linear, assistant: expected });
    const persisted = await configuration(f, headers);
    assert.deepEqual(persisted.assistant, expected);
    assertSummary(persisted, longSummary);
    assert.deepEqual((await override(f, headers, { assistant: { livePrompt } })).effectiveSettings.assistant, expected);
  }
  assert.equal(encoded({ ...assistant, livePrompt: promptAtBudget(12_000) }), 12_000);
  assert.equal(encoded({ ...assistant, livePrompt: promptAtBudget(12_001) }), 12_001);
  await save(f, headers, { ...summary, linear, assistant });
  await override(f, headers, { assistant: null });
  const workspaceBefore = await configuration(f, headers);
  const meetingBefore = await meetingConfiguration(f, headers);
  const invalidFields: Record<string, unknown>[] = [
    { notesEnabled: "false" }, { notesEnabled: 0 }, { notesEnabled: null },
    { liveEnabled: "true" }, { liveEnabled: 1 }, { liveEnabled: null },
    { livePrompt: "" }, { livePrompt: "   " }, { livePrompt: 42 }, { livePrompt: "p".repeat(8001) },
    { livePrompt: promptAtBudget(12_001) }, { audience: "public" }, { audience: false },
    { toolNames: "linear_search_issues" }, { toolNames: ["linear_search_issues"] },
    { toolNames: [7] }, { extra: true },
  ];
  for (const invalid of [null, [], true, ...invalidFields.map(fields => ({ ...assistant, ...fields })), ...Object.keys(assistant).map(key => Object.fromEntries(Object.entries(assistant).filter(([field]) => field !== key)))]) {
    await status(await request(f, "/api/settings", headers, "POST", { ...summary, prompt: "Must not be saved.", linear, assistant: invalid }), 400, "invalid workspace assistant");
    assert.deepEqual(await configuration(f, headers), workspaceBefore);
  }
  for (const invalid of [[], true, ...invalidFields.filter(fields => !("notesEnabled" in fields && fields.notesEnabled === null) && !("liveEnabled" in fields && fields.liveEnabled === null))]) {
    await status(await request(f, "/api/meetings/meeting/settings", headers, "PUT", { language: "French", assistant: invalid }), 400, "invalid meeting assistant");
    assert.deepEqual(await meetingConfiguration(f, headers), meetingBefore);
    assert.deepEqual(await configuration(f, headers), workspaceBefore);
  }
  await status(await request(f, "/api/settings", headers, "POST", { ...summary, prompt: "", linear, assistant: { ...assistant, liveEnabled: true } }), 400, "invalid summary remains invalid");
  assert.deepEqual(await configuration(f, headers), workspaceBefore);
});

test("settings keep stored-role, CSRF, and tenant boundaries for assistant mutations and inherited reads", async t => {
  const f = fixture(t); const headers = await signed(f); const otherHeaders = await signed(f, "other");
  event(f); event(f, "meeting", "other"); event(f, "foreign-only", "other");
  await save(f, headers, { ...summary, linear });
  await save(f, otherHeaders, { ...summary, prompt: "Other workspace summary instructions.", linear });
  await override(f, headers, { language: "French" });
  const workspaceBefore = await configuration(f, headers);
  const meetingBefore = await meetingConfiguration(f, headers);
  const otherBefore = await configuration(f, otherHeaders);
  const otherMeetingBefore = await meetingConfiguration(f, otherHeaders);
  const mutations = [
    { path: "/api/settings", method: "POST", value: { ...summary, linear, assistant: { ...assistant, notesEnabled: false, liveEnabled: true } } },
    { path: "/api/meetings/meeting/settings", method: "PUT", value: { assistant: { notesEnabled: false, liveEnabled: true } } },
  ];
  for (const mutation of mutations) {
    await status(await request(f, mutation.path, {}, mutation.method, mutation.value), 401, "missing session");
    for (const invalid of [
      { cookie: headers.cookie, "content-type": "application/json" },
      { ...headers, origin: "https://untrusted.example" },
      { ...headers, "x-csrf-token": "wrong" },
    ]) await status(await request(f, mutation.path, invalid, mutation.method, mutation.value), 403, "invalid CSRF or origin");
  }
  f.sqlite.exec("UPDATE memberships SET role = 'member' WHERE organization_id = 'org' AND user_id = 'u'");
  for (const mutation of mutations) await status(await request(f, mutation.path, headers, mutation.method, mutation.value), 403, "demoted session cannot configure");
  assert.deepEqual(await configuration(f, headers), workspaceBefore, "member can read unchanged workspace settings");
  assert.deepEqual(await meetingConfiguration(f, headers), meetingBefore, "member can read unchanged inherited settings");
  f.sqlite.exec("UPDATE memberships SET role = 'admin' WHERE organization_id = 'org' AND user_id = 'u'");
  await save(f, headers, { ...summary, linear });
  await status(await request(f, "/api/meetings/foreign-only", headers), 404, "foreign meeting read");
  await status(await request(f, "/api/meetings/foreign-only/settings", headers, "PUT", { assistant: { liveEnabled: true } }), 404, "foreign meeting write");
  await status(await request(f, "/api/settings", headers, "POST", { ...summary, linear, assistant, organizationId: "other" }), 400, "body cannot select another workspace");
  assert.deepEqual(await configuration(f, headers), workspaceBefore);
  assert.deepEqual(await meetingConfiguration(f, headers), meetingBefore);
  await status(await request(f, "/api/settings?organizationId=other", headers, "POST", { ...summary, language: "German", linear }), 200, "workspace follows session, not query");
  assert.equal((await configuration(f, headers)).language, "German");
  assert.deepEqual((await configuration(f, headers)).assistant, workspaceBefore.assistant);
  await override(f, headers, { language: "German" });
  assert.deepEqual(await configuration(f, otherHeaders), otherBefore);
  assert.deepEqual(await meetingConfiguration(f, otherHeaders), otherMeetingBefore, "same meeting id in another tenant is unchanged");
  f.sqlite.exec("DELETE FROM memberships WHERE organization_id = 'org' AND user_id = 'u'");
  for (const path of ["/api/overview", "/api/meetings/meeting"]) await status(await request(f, path, headers), 401, "revoked membership cannot read");
  for (const mutation of mutations) await status(await request(f, mutation.path, headers, mutation.method, mutation.value), 401, "revoked membership cannot configure");
  f.sqlite.exec("INSERT INTO memberships VALUES ('org','u','owner')");
  assert.equal((await configuration(f, headers)).language, "German");
  assert.equal((await meetingConfiguration(f, headers)).effectiveSettings.language, "German");
  assert.deepEqual((await configuration(f, headers)).assistant, workspaceBefore.assistant);
});
