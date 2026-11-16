import assert from "node:assert/strict";
import test from "node:test";
import type { TestContext } from "node:test";
import { DatabaseSync } from "node:sqlite";
import type { SQLInputValue } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { getCurrentRevision, requestRevision } from "../src/meeting-revisions.ts";
import type { RevisionEnv, RevisionRequest } from "../src/meeting-revisions.ts";
import type { AuthSession } from "../src/auth.ts";
import { HttpError } from "../src/runtime.ts";
import type { Database, Statement } from "../src/runtime.ts";

const auth = { userId: "user", organizationId: "org", role: "owner" } as AuthSession;
const prefix = "organizations/org/meetings/meeting/generations/1/";
const transcript = { segments: [
  { id: "s1", startMs: 123, endMs: 1250, text: "Ship on Tuesday.", speaker: null },
  { id: "s2", startMs: 2000, endMs: 3456, text: "I will deploy.", speaker: "speaker-0" },
] };
const summary = { overview: "Ship on Tuesday.", decisions: [{ text: "Ship on Tuesday.", evidence: ["s1"] }], actions: [] };
const regenerated = { overview: "Ship on Wednesday.", decisions: [{ text: "Ship on Wednesday.", evidence: ["s1"] }], actions: [{ text: "Deploy", evidence: ["s2"], owner: null, due: null }] };
function input(overrides: Partial<RevisionRequest> = {}): RevisionRequest {
  return { expectedGeneration: 1, expectedRevision: 0, regenerateSummary: true, idempotencyKey: "regenerate", ...overrides };
}
function status(...statuses: number[]) {
  return (error: unknown) => error instanceof HttpError && statuses.includes(error.status);
}
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
async function entered(pending: Promise<unknown>, started: Promise<void>) {
  await Promise.race([started, pending.then(() => { assert.fail("Revision finished before entering the awaited AI call"); })]);
}
function fixture(t: TestContext) {
  t.mock.method(globalThis, "fetch", async () => { assert.fail("Revision tests must not contact external providers"); });
  const sqlite = new DatabaseSync(":memory:");
  t.after(() => sqlite.close());
  const directory = new URL("../../pipeline/migrations/", import.meta.url);
  for (const name of readdirSync(directory).filter(name => name.endsWith(".sql")).sort()) sqlite.exec(readFileSync(new URL(name, directory), "utf8"));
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
  sqlite.exec(`INSERT INTO users VALUES ('user','sub','user@example.test',1);
    INSERT INTO organizations (id,name) VALUES ('org','Workspace'),('other','Other');
    INSERT INTO memberships VALUES ('org','user','owner');
    INSERT INTO meeting_heads (organization_id,meeting_id,generation,tombstoned) VALUES ('org','meeting',1,0);
    INSERT INTO meeting_jobs (organization_id,meeting_id,generation,state,audio_key,transcript_key,summary_key)
    VALUES ('org','meeting',1,'ready','${prefix}audio','${prefix}transcript.json','${prefix}summary.json')`);
  const objects = new Map<string, string>([
    [`${prefix}transcript.json`, JSON.stringify(transcript)],
    [`${prefix}summary.json`, JSON.stringify(summary)],
  ]);
  const reads: string[] = [], writes: string[] = [];
  const aiCalls: Array<{ model: string; input: Record<string, unknown> }> = [];
  let onGet = async (_key: string) => {};
  let onPut = async (_key: string) => {};
  let onAI = async (): Promise<unknown> => ({ response: regenerated });
  const env: RevisionEnv = { JOBS: db, ARTIFACTS: {
    async get(key) {
      reads.push(key);
      const body = objects.get(key);
      await onGet(key);
      if (body === undefined) return null;
      const bytes = new TextEncoder().encode(body);
      return { size: bytes.byteLength, httpMetadata: { contentType: "application/json" }, async arrayBuffer() { return Uint8Array.from(bytes).buffer; } };
    },
    async put(key, bytes, options) {
      writes.push(key);
      assert.ok(key.startsWith(`${prefix}revisions/`), "Only generation-scoped revision artifacts may be written");
      assert.deepEqual(options.onlyIf, { etagDoesNotMatch: "*" });
      await onPut(key);
      if (objects.has(key)) return null;
      objects.set(key, new TextDecoder().decode(bytes));
      return {};
    },
  }, AI: { async run(model, providerInput) { aiCalls.push({ model, input: providerInput }); return onAI(); } } };
  return { env, sqlite, objects, reads, writes, aiCalls,
    onGet(callback: typeof onGet) { onGet = callback; },
    onPut(callback: typeof onPut) { onPut = callback; },
    onAI(callback: typeof onAI) { onAI = callback; },
  };
}

test("revisions edit only text and speaker, retain immutable history, and regenerate once per key", async t => {
  const f = fixture(t);
  assert.deepEqual(await getCurrentRevision(f.env, auth, "meeting"), { revision: 0, transcript, summary });
  const original = new Map(f.objects);
  const edits = [{ segmentId: "s1", text: "Ship on Wednesday.", speaker: "Alice" }, { segmentId: "s2", speaker: null }];
  const edited = { segments: [{ ...transcript.segments[0], text: "Ship on Wednesday.", speaker: "Alice" }, { ...transcript.segments[1], speaker: null }] };
  const editRequest = input({ edits, regenerateSummary: false, idempotencyKey: "edit" });
  assert.deepEqual(await requestRevision(f.env, auth, "meeting", editRequest), { revision: 1, status: "ready" });
  assert.deepEqual(await getCurrentRevision(f.env, auth, "meeting"), { revision: 1, transcript: edited, summary });
  assert.equal(f.aiCalls.length, 0);
  assert.deepEqual(f.writes.slice().sort(), [`${prefix}revisions/1/summary.json`, `${prefix}revisions/1/transcript.json`]);
  const firstRevision = new Map(f.objects);
  const regenerateRequest = input({ expectedRevision: 1 });
  const result = await requestRevision(f.env, auth, "meeting", regenerateRequest);
  assert.deepEqual(result, { revision: 2, status: "ready" });
  assert.deepEqual(await getCurrentRevision(f.env, auth, "meeting"), { revision: 2, transcript: edited, summary: regenerated });
  assert.equal(f.aiCalls.length, 1);
  const messages = f.aiCalls[0].input.messages as Array<{ role: string; content: string }>;
  assert.deepEqual(JSON.parse(messages.find(message => message.role === "user")!.content).transcript, edited);
  assert.deepEqual(await requestRevision(f.env, auth, "meeting", regenerateRequest), result);
  assert.equal(f.aiCalls.length, 1, "An idempotent replay must not run inference again");
  for (const [key, value] of firstRevision) assert.equal(f.objects.get(key), value, key);
  for (const [key, value] of original) assert.equal(f.objects.get(key), value, key);
  assert.deepEqual(JSON.parse(f.objects.get(`${prefix}revisions/2/transcript.json`)!), edited);
  assert.deepEqual(JSON.parse(f.objects.get(`${prefix}revisions/2/summary.json`)!), regenerated);
  assert.equal(f.sqlite.prepare("SELECT generation FROM meeting_heads WHERE organization_id = 'org' AND meeting_id = 'meeting'").get()!.generation, 1);
  for (const stale of [input({ idempotencyKey: "stale-revision" }), input({ expectedGeneration: 2, expectedRevision: 2, idempotencyKey: "stale-capture" })]) {
    await assert.rejects(requestRevision(f.env, auth, "meeting", stale), status(409));
  }
  assert.equal(f.aiCalls.length, 1);
});

test("revisions use current tenant membership and reject unsafe edits before storage or inference", async t => {
  const f = fixture(t);
  f.sqlite.exec("UPDATE memberships SET role = 'member'");
  for (const request of [input(), input({ edits: [{ segmentId: "s1", text: "Changed" }], regenerateSummary: false })]) {
    await assert.rejects(requestRevision(f.env, auth, "meeting", request), status(403));
  }
  assert.deepEqual(await getCurrentRevision(f.env, auth, "meeting"), { revision: 0, transcript, summary });
  await assert.rejects(getCurrentRevision(f.env, { ...auth, organizationId: "other" }, "meeting"), status(403));
  await assert.rejects(requestRevision(f.env, { ...auth, organizationId: "other" }, "meeting", input()), status(403));
  f.sqlite.exec("DELETE FROM memberships");
  await assert.rejects(getCurrentRevision(f.env, auth, "meeting"), status(403));
  f.sqlite.exec("INSERT INTO memberships VALUES ('org','user','admin'); INSERT INTO memberships VALUES ('other','user','member')");
  assert.equal(await getCurrentRevision(f.env, { ...auth, organizationId: "other" }, "meeting"), null);
  const invalid = [
    { edits: [{ segmentId: "missing", text: "Invented segment" }] },
    { edits: [{ segmentId: "s1", text: " " }] },
    { edits: [{ segmentId: "s1", text: "x".repeat(10_001) }] },
    { edits: [{ segmentId: "s1", speaker: " " }] },
    { edits: [{ segmentId: "s1", speaker: "x".repeat(201) }] },
    { edits: [{ segmentId: "s1", startMs: 0, text: "Retimed" }] },
    { edits: [{ segmentId: "s1", id: "new", text: "Renamed" }] },
    { edits: [{ segmentId: "s1", text: "A" }, { segmentId: "s1", text: "B" }] },
    { edits: [{ segmentId: "s1", text: null }] },
    { edits: Array.from({ length: 201 }, (_, i) => ({ segmentId: `s${i + 1}`, text: "Changed" })) },
    { expectedGeneration: 0 }, { expectedRevision: -1 }, { expectedRevision: 0.5 },
    { idempotencyKey: "" }, { idempotencyKey: "x".repeat(129) }, { idempotencyKey: "../escape" },
  ];
  for (const value of invalid) {
    await assert.rejects(requestRevision(f.env, auth, "meeting", { ...input({ regenerateSummary: false }), ...value } as unknown as RevisionRequest), status(400));
  }
  assert.deepEqual(f.writes, []); assert.equal(f.aiCalls.length, 0);
  assert.ok(f.reads.every(key => key.startsWith(prefix)));
  assert.deepEqual(await requestRevision(f.env, { ...auth, role: "member" }, "meeting", input({ regenerateSummary: false, idempotencyKey: "x".repeat(128), edits: [{ segmentId: "s1", text: "x".repeat(10_000), speaker: "x".repeat(200) }] })), { revision: 1, status: "ready" });
  const current = await getCurrentRevision(f.env, auth, "meeting");
  assert.equal(current!.transcript.segments[0].text.length, 10_000);
  assert.equal(current!.transcript.segments[0].speaker!.length, 200);
});

test("concurrent revision claims share an idempotent result and reject a competing writer", { timeout: 5000 }, async t => {
  const f = fixture(t), started = deferred(), release = deferred();
  f.onAI(async () => {
    assert.equal(f.aiCalls.length, 1, "Concurrent claims must not repeat inference");
    started.resolve(); await release.promise; return { response: regenerated };
  });
  const first = requestRevision(f.env, auth, "meeting", input());
  first.catch(() => {});
  let replay: Promise<{ revision: number; status: "pending" | "ready" }> | undefined;
  try {
    await entered(first, started.promise);
    assert.deepEqual(await getCurrentRevision(f.env, auth, "meeting"), { revision: 0, transcript, summary });
    replay = requestRevision(f.env, auth, "meeting", input());
    replay.catch(() => {});
    await assert.rejects(requestRevision(f.env, auth, "meeting", input({ idempotencyKey: "competitor" })), status(409));
  } finally { release.resolve(); }
  assert.deepEqual(await first, { revision: 1, status: "ready" });
  const duplicate = await replay!;
  assert.equal(duplicate.revision, 1); assert.ok(["pending", "ready"].includes(duplicate.status));
  assert.equal(f.aiCalls.length, 1);
  assert.deepEqual(await getCurrentRevision(f.env, auth, "meeting"), { revision: 1, transcript, summary: regenerated });
  assert.equal(f.objects.size, 4);
});

test("deletion, capture changes, and revoked membership fence publication and awaited private reads", { timeout: 5000 }, async t => {
  const mutations = [
    "INSERT INTO deleted_meetings VALUES ('org','meeting',1)",
    "UPDATE meeting_heads SET tombstoned = 1",
    "UPDATE meeting_jobs SET tombstoned = 1",
    "UPDATE meeting_heads SET generation = 2",
    "DELETE FROM memberships",
  ];
  for (const mutation of mutations) {
    const f = fixture(t), started = deferred(), release = deferred();
    f.onAI(async () => { started.resolve(); await release.promise; return { response: regenerated }; });
    const pending = requestRevision(f.env, auth, "meeting", input());
    pending.catch(() => {});
    try { await entered(pending, started.promise); f.sqlite.exec(mutation); }
    finally { release.resolve(); }
    await assert.rejects(pending, status(403, 404, 409), mutation);
    if (mutation === "DELETE FROM memberships") await assert.rejects(getCurrentRevision(f.env, auth, "meeting"), status(403));
    else assert.equal(await getCurrentRevision(f.env, auth, "meeting"), null, mutation);
    assert.equal(f.objects.get(`${prefix}transcript.json`), JSON.stringify(transcript));
    assert.equal(f.objects.get(`${prefix}summary.json`), JSON.stringify(summary));
  }
  for (const mutation of mutations) {
    const f = fixture(t);
    let changed = false;
    f.onGet(async () => { if (!changed) { changed = true; f.sqlite.exec(mutation); } });
    if (mutation === "DELETE FROM memberships") await assert.rejects(getCurrentRevision(f.env, auth, "meeting"), status(403));
    else assert.equal(await getCurrentRevision(f.env, auth, "meeting"), null, mutation);
    assert.ok(changed, "The mutation must occur during an artifact read");
  }
  for (const mutation of mutations.slice(0, 4)) {
    const f = fixture(t); f.sqlite.exec(mutation);
    await assert.rejects(requestRevision(f.env, auth, "meeting", input()), status(404, 409), mutation);
    assert.deepEqual(f.writes, []); assert.equal(f.aiCalls.length, 0);
  }
});

test("not-ready originals, ungrounded AI, and incomplete R2 writes never replace current notes", async t => {
  const pending = fixture(t);
  pending.sqlite.exec("UPDATE meeting_jobs SET state = 'transcribed', summary_key = NULL");
  assert.equal(await getCurrentRevision(pending.env, auth, "meeting"), null);
  await assert.rejects(requestRevision(pending.env, auth, "meeting", input()), status(409));
  assert.deepEqual(pending.writes, []); assert.equal(pending.aiCalls.length, 0);
  for (const failure of ["ungrounded", "provider", "storage"]) {
    const f = fixture(t);
    if (failure === "ungrounded") f.onAI(async () => ({ response: { ...regenerated, decisions: [{ text: "Unsupported", evidence: ["invented-id"] }] } }));
    if (failure === "provider") f.onAI(async () => { throw new Error("Simulated AI failure"); });
    if (failure === "storage") f.onPut(async key => { if (key.endsWith("summary.json")) throw new Error("Simulated R2 failure"); });
    await assert.rejects(requestRevision(f.env, auth, "meeting", input()), Error, failure);
    assert.deepEqual(await getCurrentRevision(f.env, auth, "meeting"), { revision: 0, transcript, summary }, failure);
    assert.equal(f.sqlite.prepare("SELECT generation FROM meeting_heads WHERE organization_id = 'org' AND meeting_id = 'meeting'").get()!.generation, 1);
  }
});
