import assert from "node:assert/strict";
import test from "node:test";
import type { TestContext } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import worker from "../src/index.ts";
import { hash } from "../src/runtime.ts";
import type { Database, Env, Statement } from "../src/runtime.ts";

const SCHEDULER = "scheduler-token-00000000000000000000000";

function fixture(t: TestContext) {
  const sqlite = new DatabaseSync(":memory:");
  t.after(() => sqlite.close());
  const migrations = new URL("../../pipeline/migrations/", import.meta.url);
  for (const name of readdirSync(migrations).filter(name => name.endsWith(".sql")).sort()) sqlite.exec(readFileSync(new URL(name, migrations), "utf8"));
  class Query implements Statement {
    values: unknown[] = [];
    readonly sql: string;
    constructor(sql: string) { this.sql = sql; }
    bind(...values: unknown[]) { this.values = values; return this; }
    async first<T>() { return (sqlite.prepare(this.sql).get(...this.values as never[]) ?? null) as T | null; }
    async all<T>() { return { results: sqlite.prepare(this.sql).all(...this.values as never[]) as T[] }; }
    async run() { return { meta: { changes: Number(sqlite.prepare(this.sql).run(...this.values as never[]).changes) } }; }
  }
  const db: Database = {
    prepare: sql => new Query(sql),
    async batch(queries) {
      sqlite.exec("BEGIN");
      try { const results = []; for (const query of queries) results.push(await query.run()); sqlite.exec("COMMIT"); return results; }
      catch (error) { sqlite.exec("ROLLBACK"); throw error; }
    },
  };
  sqlite.exec(`INSERT INTO users VALUES ('u','google-sub','person@example.com',1);
    INSERT INTO organizations VALUES ('org','Personal','u');
    INSERT INTO memberships VALUES ('org','u','owner');
    INSERT INTO meeting_heads VALUES ('org','meeting',1,0);
    INSERT INTO meeting_jobs (organization_id, meeting_id, generation, state, audio_key) VALUES ('org','meeting',1,'pending','organizations/org/meetings/meeting/generations/1/audio');
    INSERT INTO processing_failures VALUES ('org','meeting',1,'processing_exhausted',5,1000);`);
  const token = "s".repeat(43);
  const insert = sqlite.prepare("INSERT INTO sessions VALUES (?, 'u', 'org', 'csrf', ?)");
  const env: Env = {
    JOBS: db, ARTIFACTS: { async get() { return null; } }, APP_ORIGIN: "https://app.example.com",
    GOOGLE_CLIENT_ID: "google-client", GOOGLE_CLIENT_SECRET: "google-secret",
    LINEAR_CLIENT_ID: "linear-client", LINEAR_CLIENT_SECRET: "linear-secret",
    TOKEN_ENCRYPTION_KEY: btoa("k".repeat(32)), INGEST_SCHEDULER_TOKEN: SCHEDULER,
  };
  return { sqlite, env, token, headers: { cookie: `__Host-session=${token}`, origin: env.APP_ORIGIN, "x-csrf-token": "csrf", "content-type": "application/json" }, insert };
}

async function prepare(t: TestContext) {
  const f = fixture(t);
  f.insert.run(await hash(f.token), Date.now() + 600_000);
  return f;
}

test("meeting detail exposes a failed processing job and authorized retry queues it through the pipeline", async t => {
  const f = await prepare(t);
  const calls: Request[] = [];
  f.env.CAPTURE_PIPELINE = {
    async fetch(request: Request) {
      calls.push(request);
      return Response.json({ status: "queued" }, { status: 202 });
    },
  };
  const detail = await worker.fetch(new Request(`${f.env.APP_ORIGIN}/api/meetings/meeting`, { headers: f.headers }), f.env);
  assert.equal(detail.status, 200);
  assert.deepEqual((await detail.json() as any).processingFailure, { code: "processing_exhausted", attempts: 5, recordedAt: 1000 });
  const response = await worker.fetch(new Request(`${f.env.APP_ORIGIN}/api/meetings/meeting/processing/retry`, { method: "POST", headers: f.headers }), f.env);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: "queued" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://pipeline.internal/internal/processing-retry");
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].redirect, "manual");
  assert.equal(calls[0].headers.get("authorization"), `Bearer ${SCHEDULER}`);
  assert.equal(calls[0].headers.get("content-type"), "application/json");
  assert.deepEqual(JSON.parse(await calls[0].text()), { organizationId: "org", meetingId: "meeting", generation: 1 });
  assert.equal(f.sqlite.prepare("SELECT action, actor_user_id, meeting_id FROM audit_events").get()!.action, "processing_retried");
  assert.ok(!JSON.stringify(await worker.fetch(new Request(`${f.env.APP_ORIGIN}/api/meetings/meeting`, { headers: f.headers }), f.env)).includes(SCHEDULER));
});

test("retry requires workspace configure permission, configured pipeline and honest pipeline outcomes", async t => {
  const f = await prepare(t);
  f.sqlite.exec("UPDATE memberships SET role = 'member'");
  assert.equal((await worker.fetch(new Request(`${f.env.APP_ORIGIN}/api/meetings/meeting/processing/retry`, { method: "POST", headers: f.headers }), f.env)).status, 403);
  f.sqlite.exec("UPDATE memberships SET role = 'admin'");
  assert.equal((await worker.fetch(new Request(`${f.env.APP_ORIGIN}/api/meetings/meeting/processing/retry`, { method: "POST", headers: f.headers }), f.env)).status, 503);
  f.env.CAPTURE_PIPELINE = { async fetch() { return new Response("no", { status: 409 }); } } as any;
  assert.equal((await worker.fetch(new Request(`${f.env.APP_ORIGIN}/api/meetings/meeting/processing/retry`, { method: "POST", headers: f.headers }), f.env)).status, 409);
  f.env.CAPTURE_PIPELINE = { async fetch() { throw new Error("private failure"); } } as any;
  const unavailable = await worker.fetch(new Request(`${f.env.APP_ORIGIN}/api/meetings/meeting/processing/retry`, { method: "POST", headers: f.headers }), f.env);
  assert.equal(unavailable.status, 502);
  assert.ok(!(await unavailable.text()).includes("private failure"));
  f.env.CAPTURE_PIPELINE = { async fetch() { return new Response("bad", { status: 500 }); } } as any;
  assert.equal((await worker.fetch(new Request(`${f.env.APP_ORIGIN}/api/meetings/meeting/processing/retry`, { method: "POST", headers: f.headers }), f.env)).status, 502);
  f.env.CAPTURE_PIPELINE = { async fetch() { return Response.json({ status: "queued" }, { status: 202 }); } } as any;
  f.sqlite.exec("DELETE FROM processing_failures");
  const cleared = await worker.fetch(new Request(`${f.env.APP_ORIGIN}/api/meetings/meeting`, { headers: f.headers }), f.env);
  assert.equal((await cleared.json() as any).processingFailure, null);
});
