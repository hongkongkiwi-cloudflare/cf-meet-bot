import assert from "node:assert/strict";
import test from "node:test";
import type { TestContext } from "node:test";
import { DatabaseSync } from "node:sqlite";
import type { SQLInputValue } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { saveTokens } from "../src/auth.ts";
import type { AuthSession } from "../src/auth.ts";
import { reconcileExport } from "../src/export-reconciliation.ts";
import type { ReconcileRequest } from "../src/export-reconciliation.ts";
import { exportNotes } from "../src/note-exports.ts";
import { approvalKey } from "../src/security.ts";
import { notesExportKey } from "../src/sharing-policy.ts";
import { HttpError } from "../src/runtime.ts";
import type { Database, Env, Statement } from "../src/runtime.ts";

const auth: AuthSession = { userId: "user", organizationId: "org", role: "owner", tokenHash: "session", email: "owner@example.test", organizationName: "Workspace", csrfToken: "csrf" };
const prefix = "organizations/org/meetings/meeting/generations/1/";
const documentId = "reconciliation_document";
const documentUrl = `https://docs.google.com/document/d/${documentId}/edit`;
const issueId = "22222222-2222-4222-8222-222222222222";
const issueUrl = "https://linear.app/example/issue/REC-1/release";

async function fixture(t: TestContext, revision = 0) {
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
    async run() { return { meta: { changes: Number(sqlite.prepare(this.sql).run(...this.values).changes) } }; }
  }
  const db: Database = { prepare: sql => new Query(sql), async batch(queries) {
    sqlite.exec("BEGIN");
    try { const result = []; for (const query of queries) result.push(await query.run()); sqlite.exec("COMMIT"); return result; }
    catch (error) { sqlite.exec("ROLLBACK"); throw error; }
  } };
  sqlite.exec(`INSERT INTO users VALUES ('user','sub','owner@example.test',1);
    INSERT INTO organizations (id,name) VALUES ('org','Workspace'),('other','Other');
    INSERT INTO memberships VALUES ('org','user','owner');
    INSERT INTO meeting_heads VALUES ('org','meeting',1,0);
    INSERT INTO meeting_jobs (organization_id,meeting_id,generation,state,audio_key,transcript_key,summary_key)
      VALUES ('org','meeting',1,'ready','${prefix}audio','${prefix}transcript.json','${prefix}summary.json')`);
  const transcript = { segments: [{ id: "s1", startMs: 0, endMs: 1000, text: "Prepare the release.", speaker: null }] };
  const summary = { overview: `Reviewed release ${revision}.`, decisions: [{ text: "Ship the reviewed build.", evidence: ["s1"] }], actions: [{ text: "Prepare the release.", evidence: ["s1"], owner: "Alice", due: "2031-01-20" }] };
  const objects = new Map([[`${prefix}transcript.json`, JSON.stringify(transcript)], [`${prefix}summary.json`, JSON.stringify(summary)]]);
  if (revision > 0) {
    sqlite.prepare("INSERT INTO meeting_revision_heads VALUES ('org','meeting',1,?)").run(revision);
    sqlite.prepare(`INSERT INTO meeting_revisions (organization_id,meeting_id,generation,revision,expected_revision,idempotency_key,payload_digest,status)
      VALUES ('org','meeting',1,?,?,?,'fixture-digest','ready')`).run(revision, revision - 1, `edit_${revision}`);
    objects.set(`${prefix}revisions/${revision}/transcript.json`, JSON.stringify(transcript));
    objects.set(`${prefix}revisions/${revision}/summary.json`, JSON.stringify(summary));
  }
  const env: Env = { JOBS: db, ARTIFACTS: { async get(key) {
    const value = objects.get(key);
    if (value === undefined) return null;
    const bytes = new TextEncoder().encode(value);
    return { size: bytes.byteLength, async arrayBuffer() { return Uint8Array.from(bytes).buffer; } };
  } }, APP_ORIGIN: "https://app.example.test", GOOGLE_CLIENT_ID: "client", GOOGLE_CLIENT_SECRET: "local-secret",
    LINEAR_CLIENT_ID: "linear-client", LINEAR_CLIENT_SECRET: "local-secret", TOKEN_ENCRYPTION_KEY: btoa("k".repeat(32)) };
  for (const [provider, scope] of [["google_drive", "https://www.googleapis.com/auth/drive.file"], ["linear", "read,issues:create"], ["slack", "chat:write"]]) {
    await saveTokens(env, "org", provider, { access_token: "local-provider-token", expires_at: Date.now() + 3600_000, scope }, provider === "slack" ? { teamId: "T123" } : {});
  }
  let seeding = true, text = "", reads = 0;
  const unexpected: string[] = [];
  let onRead = async () => {};
  let response = () => Response.json({ documentId, title: "Recorded meeting", body: { content: [
    { startIndex: 0, endIndex: 1, sectionBreak: { sectionStyle: {} } },
    ...`${text}\n`.split(/(?<=\n)/).filter(Boolean).map(content => ({ paragraph: { elements: [{ textRun: { content } }] } })),
  ] } });
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const target = new URL(String(input)), method = init?.method ?? "GET";
    if (seeding && target.href === "https://docs.googleapis.com/v1/documents" && method === "POST") return Response.json({ documentId });
    if (seeding && target.href === `https://docs.googleapis.com/v1/documents/${documentId}:batchUpdate` && method === "POST") {
      const body = JSON.parse(String(init?.body)) as { requests: Array<{ insertText: { text: string } }> };
      text = body.requests[0].insertText.text;
      throw new TypeError("Simulated lost insertion response");
    }
    if (!seeding && target.origin === "https://docs.googleapis.com" && target.pathname === `/v1/documents/${documentId}` && method === "GET") {
      reads++;
      assert.equal(init?.redirect, "manual", "Readback must not follow redirects with provider credentials");
      assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer local-provider-token");
      await onRead();
      return response();
    }
    if (!seeding && target.href === "https://api.linear.app/graphql" && method === "POST") {
      const body = JSON.parse(String(init?.body)) as { query: string; variables: Record<string, unknown> };
      if (/^\s*query\b/.test(body.query) && /\bissue\s*\(/.test(body.query) && Object.values(body.variables).includes(issueId)) {
        reads++;
        assert.equal(init?.redirect, "manual");
        return Response.json({ data: { issue: { id: issueId, url: issueUrl, title: summary.actions[0].text, description: "Prepare the release.\n\nTranscript evidence: s1" } } });
      }
    }
    unexpected.push(`${method} ${target.origin}${target.pathname}`);
    throw new Error("Unexpected external request in reconciliation");
  });
  t.after(() => assert.deepEqual(unexpected, [], "Reconciliation must never write, search arbitrary URLs, request extra grants, or call an unmocked provider"));
  assert.deepEqual(await exportNotes(env, auth, "meeting", 1, "google-doc", false, revision), { status: "unknown", url: documentUrl });
  assert.ok(text.includes(summary.overview), "Seed content must come from the actual approved export");
  seeding = false;
  const request: ReconcileRequest = { kind: "google-doc", operationKey: notesExportKey("org", "meeting", 1, "google-doc", "drive", revision) };
  function row() { return { ...sqlite.prepare("SELECT * FROM note_exports WHERE operation_key = ?").get(request.operationKey)! }; }
  function other(kind: "linear" | "slack"): ReconcileRequest {
    const operationKey = kind === "linear" ? approvalKey("org", "meeting", 1, 0, revision) : notesExportKey("org", "meeting", 1, "slack", "T123_C123", revision);
    if (kind === "linear") sqlite.prepare(`INSERT INTO linear_exports (operation_key,organization_id,meeting_id,generation,revision,action_index,status,claim_id,lease_until,issue_id,issue_url,created_at)
      VALUES (?,'org','meeting',1,?,0,'unknown','legacy',1,?,?,1)`).run(operationKey, revision, issueId, issueUrl);
    else sqlite.prepare(`INSERT INTO note_exports (operation_key,organization_id,meeting_id,generation,revision,kind,destination,fingerprint,status,claim_id,lease_until,provider_version,external_id,url,created_at)
      SELECT ?,'org','meeting',1,?,'slack','T123_C123','legacy','unknown','legacy',1,version,'1.000001',?,1 FROM oauth_connections WHERE organization_id = 'org' AND provider = 'slack'`).run(operationKey, revision, documentUrl);
    return { kind, operationKey };
  }
  return { env, sqlite, request, text, row, other, reads: () => reads,
    reconcile: (actor = auth, input = request) => reconcileExport(env, actor, input),
    respond(callback: typeof response) { response = callback; }, onRead(callback: typeof onRead) { onRead = callback; },
  };
}

function rejected(...statuses: number[]) { return (error: unknown) => error instanceof HttpError && statuses.includes(error.status); }

// Google Docs preserves the document's final newline in addition to the inserted text.
function document(content: string, id = documentId) {
  return Response.json({ documentId: id, title: "Recorded meeting", body: { content: [{ paragraph: { elements: [{ textRun: { content: `${content}\n` } }] } }] } });
}

test("Google Docs reconciliation verifies the exported content and fingerprint without replaying a write", async t => {
  for (const revision of [0, 1]) await t.test(`exact current revision ${revision}`, async t => {
    const f = await fixture(t, revision), original = f.row();
    assert.deepEqual(await f.reconcile(), { status: "succeeded", externalFound: true, url: documentUrl, reason: "verified" });
    assert.equal(f.reads(), 1);
    assert.deepEqual(f.row(), { ...original, status: "succeeded" }, "Verification only promotes the original ledger row");
  });
  await t.test("matching text cannot override a different stored fingerprint", async t => {
    const f = await fixture(t);
    f.sqlite.exec("UPDATE note_exports SET fingerprint = 'different-approved-payload'");
    const original = f.row(), result = await f.reconcile();
    assert.equal(result.status, "unknown");
    assert.equal(result.reason, "insufficient_evidence");
    assert.deepEqual(f.row(), original);
  });
});

test("Google Docs existence, absence, and incomplete readback never make an unknown export retryable", async t => {
  const cases = ["blank", "partial", "different", "wrong document ID", "not found", "unavailable", "malformed"] as const;
  for (const scenario of cases) await t.test(scenario, async t => {
    const f = await fixture(t), original = f.row();
    f.respond(() => {
      if (scenario === "blank") return document("");
      if (scenario === "partial") return document(f.text.slice(0, Math.floor(f.text.length / 2)));
      if (scenario === "different") return document(`${f.text}Unapproved addition.\n`);
      if (scenario === "wrong document ID") return document(f.text, "another_document");
      if (scenario === "not found") return new Response(null, { status: 404 });
      if (scenario === "unavailable") return new Response(null, { status: 503 });
      return new Response("{", { headers: { "Content-Type": "application/json" } });
    });
    const result = await f.reconcile();
    assert.equal(result.status, "unknown");
    assert.equal(result.reason, scenario === "not found" ? "not_found" : ["unavailable", "malformed"].includes(scenario) ? "unavailable" : "insufficient_evidence");
    if (["blank", "partial", "different"].includes(scenario)) assert.equal(result.externalFound, true);
    if (scenario === "not found") assert.equal(result.externalFound, false);
    if (["unavailable", "malformed"].includes(scenario)) assert.equal(result.externalFound, null);
    assert.equal(f.reads(), 1);
    assert.deepEqual(f.row(), original, "Uncertain readback preserves the known ID and original unknown operation");
  });
});

test("reconciliation uses current database authority and fences organization, meeting, revision, deletion, and connection changes", async t => {
  await t.test("a current admin is allowed even when the session role is stale", async t => {
    const f = await fixture(t);
    f.sqlite.exec("UPDATE memberships SET role = 'admin'");
    assert.equal((await f.reconcile({ ...auth, role: "member" })).status, "succeeded");
  });
  const fences = [
    { name: "demoted owner", sql: "UPDATE memberships SET role = 'member'", statuses: [403] },
    { name: "removed member", sql: "DELETE FROM memberships", statuses: [403] },
    { name: "another organization's ledger", sql: "UPDATE note_exports SET organization_id = 'other'", statuses: [404], beforeOnly: true },
    { name: "new generation", sql: "UPDATE meeting_heads SET generation = 2", statuses: [404, 409] },
    { name: "new revision", sql: "INSERT INTO meeting_revision_heads VALUES ('org','meeting',1,1)", statuses: [409] },
    { name: "tombstoned meeting", sql: "UPDATE meeting_heads SET tombstoned = 1", statuses: [404, 409] },
    { name: "deleted meeting", sql: "INSERT INTO deleted_meetings VALUES ('org','meeting',1)", statuses: [404, 409], scrub: true },
    { name: "replaced connection", sql: "UPDATE oauth_connections SET version = 'replacement' WHERE provider = 'google_drive'", statuses: [409] },
  ];
  for (const fence of fences) for (const duringRead of fence.beforeOnly ? [false] : [false, true]) {
    await t.test(`${fence.name} ${duringRead ? "during" : "before"} provider read`, async t => {
      const f = await fixture(t);
      const mutate = () => {
        f.sqlite.exec(fence.sql);
        if (fence.scrub) f.sqlite.exec("UPDATE note_exports SET external_id = NULL, url = NULL");
      };
      if (duringRead) f.onRead(async () => { mutate(); }); else mutate();
      await assert.rejects(f.reconcile(), rejected(...fence.statuses));
      assert.equal(f.reads(), duringRead ? 1 : 0);
      assert.equal(f.row().status, "unknown", "A stale readback must not promote the export");
      if (fence.scrub) {
        assert.equal(f.row().external_id, null);
        assert.equal(f.row().url, null, "Late readback must not restore scrubbed provider metadata");
      }
    });
  }
});

test("missing IDs, legacy Linear evidence, and Slack's write-only grant cannot trigger blind recovery", async t => {
  for (const kind of ["google-doc", "linear", "slack"] as const) await t.test(`${kind} without a stored external ID`, async t => {
    const f = await fixture(t), request = kind === "google-doc" ? f.request : f.other(kind);
    if (kind === "linear") f.sqlite.exec("UPDATE linear_exports SET issue_id = NULL, issue_url = 'https://untrusted.example.test/lookup'");
    else f.sqlite.prepare("UPDATE note_exports SET external_id = NULL, url = 'https://untrusted.example.test/lookup' WHERE operation_key = ?").run(request.operationKey);
    const result = await f.reconcile(auth, request);
    assert.equal(result.status, "unknown");
    assert.equal(result.externalFound, null);
    assert.ok(["insufficient_evidence", "unavailable"].includes(result.reason));
    assert.equal(f.reads(), 0, "A URL is not evidence of an external identity and must never be fetched");
  });
  await t.test("a legacy Linear issue cannot prove the originally approved payload or connection", async t => {
    const f = await fixture(t), request = f.other("linear");
    const original = { ...f.sqlite.prepare("SELECT * FROM linear_exports WHERE operation_key = ?").get(request.operationKey)! };
    const result = await f.reconcile(auth, request);
    assert.equal(result.status, "unknown");
    assert.equal(result.reason, "insufficient_evidence");
    assert.equal(result.externalFound, f.reads() ? true : null, "Skipping an unverifiable legacy provider read is valid");
    assert.deepEqual({ ...f.sqlite.prepare("SELECT * FROM linear_exports WHERE operation_key = ?").get(request.operationKey)! }, original);
  });
  await t.test("Slack chat:write cannot authorize message history reads or another grant", async t => {
    const f = await fixture(t), request = f.other("slack");
    const original = { ...f.sqlite.prepare("SELECT * FROM note_exports WHERE operation_key = ?").get(request.operationKey)! };
    const result = await f.reconcile(auth, request);
    assert.equal(result.status, "unknown");
    assert.equal(result.externalFound, null);
    assert.equal(result.reason, "unavailable");
    assert.equal(f.reads(), 0);
    assert.deepEqual({ ...f.sqlite.prepare("SELECT * FROM note_exports WHERE operation_key = ?").get(request.operationKey)! }, original);
  });
});

test("already recorded outcomes remain idempotent and a failed export is never retried by reconciliation", async t => {
  await t.test("stored success stays verified", async t => {
    const f = await fixture(t);
    f.sqlite.exec("UPDATE note_exports SET status = 'succeeded'");
    const original = f.row();
    assert.deepEqual(await f.reconcile(), { status: "succeeded", externalFound: true, url: documentUrl, reason: "verified" });
    assert.deepEqual(f.row(), original);
  });
  await t.test("stored failure without an external ID stays failed without a provider call", async t => {
    const f = await fixture(t);
    f.sqlite.exec("UPDATE note_exports SET status = 'failed', external_id = NULL, url = NULL");
    const original = f.row();
    assert.equal((await f.reconcile()).status, "failed");
    assert.equal(f.reads(), 0);
    assert.deepEqual(f.row(), original);
  });
});
