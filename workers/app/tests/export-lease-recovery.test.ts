import assert from "node:assert/strict";
import test from "node:test";
import type { TestContext } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { saveTokens } from "../src/auth.ts";
import type { AuthSession } from "../src/auth.ts";
import { approveAction, exportStatuses } from "../src/linear.ts";
import { exportNotes, noteExportStatuses } from "../src/note-exports.ts";
import { requestMeetingDeletion, sweepMeetingDeletions } from "../src/meeting-governance.ts";
import type { GovernanceEnv } from "../src/meeting-governance.ts";
import { DEFAULT_SETTINGS } from "../src/security.ts";
import type { Database, Env, Statement } from "../src/runtime.ts";

const NOW = Date.parse("2031-01-15T12:00:00Z");
const PREFIX = "organizations/org/meetings/meeting/generations/1/";
const TEAM = "11111111-1111-4111-8111-111111111111";
const auth: AuthSession = { userId: "user", organizationId: "org", role: "owner", tokenHash: "session", email: "owner@example.test", organizationName: "Workspace", csrfToken: "csrf" };
type Provider = "Google Docs" | "Linear";
type ExportResult = { status: string; url?: string; issueUrl?: string };

async function fixture(t: TestContext, provider: Provider) {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const sqlite = new DatabaseSync(":memory:");
  t.after(() => sqlite.close());
  const migrations = new URL("../../pipeline/migrations/", import.meta.url);
  for (const name of readdirSync(migrations).filter(n => n.endsWith(".sql")).sort()) sqlite.exec(readFileSync(new URL(name, migrations), "utf8"));
  class Query implements Statement {
    readonly sql: string;
    values: unknown[] = [];
    constructor(sql: string) { this.sql = sql; }
    bind(...values: unknown[]) { this.values = values; return this; }
    async first<T>() { return (sqlite.prepare(this.sql).get(...this.values as never[]) ?? null) as T | null; }
    async all<T>() { return { results: sqlite.prepare(this.sql).all(...this.values as never[]) as T[] }; }
    async run() { return { meta: { changes: Number(sqlite.prepare(this.sql).run(...this.values as never[]).changes) } }; }
  }
  const db: Database = { prepare: sql => new Query(sql), async batch(queries) {
    sqlite.exec("BEGIN");
    try { const results = []; for (const query of queries) results.push(await query.run()); sqlite.exec("COMMIT"); return results; }
    catch (error) { sqlite.exec("ROLLBACK"); throw error; }
  } };
  sqlite.prepare("INSERT INTO users VALUES (?, ?, ?, ?)").run("user", "sub", auth.email, NOW);
  sqlite.prepare("INSERT INTO organizations VALUES (?, ?, ?)").run("org", "Workspace", "user");
  sqlite.prepare("INSERT INTO memberships VALUES (?, ?, ?)").run("org", "user", "owner");
  sqlite.prepare("INSERT INTO meeting_heads VALUES (?, ?, ?, ?)").run("org", "meeting", 1, 0);
  sqlite.prepare("INSERT INTO meeting_jobs (organization_id, meeting_id, generation, state, audio_key, transcript_key, summary_key) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run("org", "meeting", 1, "ready", `${PREFIX}audio`, `${PREFIX}transcript.json`, `${PREFIX}summary.json`);
  sqlite.prepare("INSERT INTO organization_settings (organization_id, model, prompt, language, linear_json) VALUES (?, ?, ?, ?, ?)")
    .run("org", DEFAULT_SETTINGS.model, DEFAULT_SETTINGS.prompt, DEFAULT_SETTINGS.language, JSON.stringify({ teamId: TEAM, projectId: null, assigneeId: null, labelIds: [] }));
  const objects = new Map([
    [`${PREFIX}transcript.json`, { segments: [{ id: "s1", startMs: 0, endMs: 1000, text: "Prepare the release.", speaker: null }] }],
    [`${PREFIX}summary.json`, { overview: "Release planning.", decisions: [], actions: [{ text: "Prepare the release.", evidence: ["s1"], owner: null, due: null }] }],
  ]);
  const env: Env & GovernanceEnv = {
    JOBS: db,
    ARTIFACTS: {
      async get(key) {
        if (!objects.has(key)) return null;
        const bytes = new TextEncoder().encode(JSON.stringify(objects.get(key)));
        return { size: bytes.byteLength, async arrayBuffer() { return bytes.buffer; } };
      },
      async list({ prefix }) { return { objects: [...objects.keys()].filter(key => key.startsWith(prefix)).map(key => ({ key })), truncated: false }; },
      async delete(keys) { for (const key of typeof keys === "string" ? [keys] : keys) objects.delete(key); },
    },
    async stopCapture() { return true; },
    APP_ORIGIN: "https://app.example.test", GOOGLE_CLIENT_ID: "client", GOOGLE_CLIENT_SECRET: "local-secret",
    LINEAR_CLIENT_ID: "linear-client", LINEAR_CLIENT_SECRET: "local-secret", TOKEN_ENCRYPTION_KEY: btoa("k".repeat(32)),
  };
  await saveTokens(env, "org", provider === "Google Docs" ? "google_drive" : "linear", { access_token: "local-provider-token", expires_at: NOW + 3600_000, scope: "test" });
  const id = provider === "Google Docs" ? "doc_recovered-123" : "22222222-2222-4222-8222-222222222222";
  const url = provider === "Google Docs" ? `https://docs.google.com/document/d/${id}/edit` : "https://linear.app/example/issue/TEST-1/release";
  const response = () => provider === "Google Docs" ? Response.json({ documentId: id }) : Response.json({ data: { issueCreate: { success: true, issue: { id, url } } } });
  let resolveStarted!: () => void;
  let resolveHeld!: (response: Response) => void;
  const startedPromise = new Promise<void>(resolve => { resolveStarted = resolve; });
  const heldPromise = new Promise<Response>(resolve => { resolveHeld = resolve; });
  const started = { promise: startedPromise, resolve: resolveStarted };
  const held = { promise: heldPromise, resolve: resolveHeld };
  let creates = 0, inserts = 0;
  const unexpected: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const target = String(input);
    if (provider === "Google Docs" && target === "https://docs.googleapis.com/v1/documents" && init?.method === "POST") {
      creates++; started.resolve(); return held.promise;
    }
    if (provider === "Google Docs" && target === `https://docs.googleapis.com/v1/documents/${id}:batchUpdate` && init?.method === "POST") {
      inserts++; return Response.json({ documentId: id, replies: [{}] });
    }
    if (provider === "Linear" && target === "https://api.linear.app/graphql" && init?.method === "POST") {
      const { query } = JSON.parse(String(init.body)) as { query: string };
      if (query.startsWith("mutation ApproveAction")) { creates++; started.resolve(); return held.promise; }
      const connection = (nodes: unknown[]) => ({ nodes, pageInfo: { hasNextPage: false, endCursor: null } });
      if (query.includes("teams(first:")) return Response.json({ data: { teams: connection([{ id: TEAM, name: "Team" }]) } });
      for (const field of ["projects", "members", "labels"]) {
        if (query.includes(`${field}(first:`)) return Response.json({ data: { team: { [field]: connection([]) } } });
      }
    }
    unexpected.push(`${init?.method} ${target}`);
    throw new Error("Unexpected local provider request");
  });
  function exportAction(retryFailed = false): Promise<ExportResult> {
    return provider === "Google Docs" ? exportNotes(env, auth, "meeting", 1, "google-doc", retryFailed) : approveAction(env, "org", "meeting", 0, 1, retryFailed);
  }
  function statuses() {
    return provider === "Google Docs" ? noteExportStatuses(env, "org", "meeting", 1) : exportStatuses(env, "org", "meeting", 1);
  }
  function expectedStatus(status: string, includeUrl = false) {
    return provider === "Google Docs" ? { googleDoc: { status, ...(includeUrl ? { url } : {}) }, slack: [] } : [{ actionIndex: 0, status, ...(includeUrl ? { issueUrl: url } : {}) }];
  }
  function identity() {
    const row = provider === "Google Docs"
      ? sqlite.prepare("SELECT status, external_id AS id, url FROM note_exports WHERE organization_id = ? AND meeting_id = ? AND generation = ?").get("org", "meeting", 1)
      : sqlite.prepare("SELECT status, issue_id AS id, issue_url AS url FROM linear_exports WHERE organization_id = ? AND meeting_id = ? AND generation = ?").get("org", "meeting", 1);
    assert.ok(row, "The original export ledger must remain present");
    return { ...row };
  }
  async function duringCreate(run: (operation: Promise<ExportResult>) => Promise<void>) {
    const operation = exportAction();
    await Promise.race([started.promise, operation.then(() => assert.fail("Export completed before the provider create request"))]);
    try { await run(operation); }
    finally { held.resolve(response()); await operation; }
  }
  return { env, sqlite, id, url, exportAction, statuses, expectedStatus, identity, duringCreate,
    finish() { held.resolve(response()); }, counts() { return { creates, inserts }; }, unexpected };
}

for (const provider of ["Google Docs", "Linear"] as const) {
  test(`${provider}: an unexpired successful export stays succeeded and deduplicates repeated approval`, async t => {
    const f = await fixture(t, provider);
    await f.duringCreate(async operation => {
      assert.deepEqual(await f.statuses(), f.expectedStatus("pending"));
      assert.equal((await f.exportAction(true)).status, "pending");
      f.finish();
      const result = await operation;
      assert.equal(result.status, "succeeded");
      assert.deepEqual(await f.exportAction(true), result);
      assert.deepEqual(await f.statuses(), f.expectedStatus("succeeded", true));
      assert.deepEqual(f.identity(), { status: "succeeded", id: f.id, url: f.url });
      assert.deepEqual(f.counts(), { creates: 1, inserts: provider === "Google Docs" ? 1 : 0 });
      assert.deepEqual(f.unexpected, []);
    });
  });

  for (const readWhileExpired of [false, true]) {
    test(`${provider}: late success preserves identity after ${readWhileExpired ? "a status reader marks the expired claim unknown" : "lease expiry without a status read"}`, async t => {
      const f = await fixture(t, provider);
      await f.duringCreate(async operation => {
        assert.deepEqual(await f.statuses(), f.expectedStatus("pending"));
        t.mock.timers.tick(120_000);
        if (readWhileExpired) {
          assert.deepEqual(await f.statuses(), f.expectedStatus("unknown"));
          assert.equal((await f.exportAction(true)).status, "unknown");
          assert.equal(f.counts().creates, 1);
        }
        f.finish();
        assert.equal((await operation).status, "unknown", "An expired claim must not publish success");
        assert.deepEqual(f.unexpected, []);
        assert.equal((await f.exportAction(true)).status, "unknown", "Manual retry must not replay an uncertain external write");
        assert.equal(f.counts().creates, 1);
        assert.deepEqual(f.identity(), { status: "unknown", id: f.id, url: f.url }, "Keep the known external identity for manual reconciliation");
        assert.deepEqual(await f.statuses(), f.expectedStatus("unknown", true));
      });
    });
  }

  test(`${provider}: a late success cannot repopulate metadata after explicit deletion scrubs an expired claim`, async t => {
    const f = await fixture(t, provider);
    await f.duringCreate(async operation => {
      t.mock.timers.tick(120_000);
      assert.deepEqual(await f.statuses(), f.expectedStatus("unknown"));
      assert.deepEqual(await requestMeetingDeletion(f.env, auth, "meeting"), { id: "meeting", status: "deleting" });
      assert.deepEqual(await sweepMeetingDeletions(f.env), { examined: 1, completed: 1, pending: 0 });
      assert.deepEqual(f.identity(), { status: "unknown", id: null, url: null });
      f.finish();
      assert.equal((await operation).status, "unknown");
      assert.deepEqual(f.unexpected, []);
      assert.deepEqual(f.identity(), { status: "unknown", id: null, url: null }, "A tombstoned meeting must not regain scrubbed external identity");
      assert.deepEqual(await f.statuses(), f.expectedStatus("unknown"));
      assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM deleted_meetings WHERE organization_id = ? AND meeting_id = ?").get("org", "meeting")!.n, 1);
      await assert.rejects(f.exportAction(true), /Meeting not found/);
      assert.deepEqual(f.counts(), { creates: 1, inserts: 0 });
    });
  });
}
