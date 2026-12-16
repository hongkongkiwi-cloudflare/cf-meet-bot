import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import type { SQLInputValue } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import worker from "../src/index.ts";

const ADMIN = "admin-token-000000000000000000000000";
const SIGNING = "signing-key-000000000000000000000000";
const SCHEDULER = "scheduler-token-00000000000000000000000";
const JOB = { organizationId: "org", meetingId: "meeting", generation: 1 };
const ENDPOINT = "https://pipeline.example/internal/processing-retry";

function fixture() {
  const sqlite = new DatabaseSync(":memory:");
  const migrations = new URL("../migrations/", import.meta.url);
  for (const name of readdirSync(migrations).filter(name => name.endsWith(".sql")).sort()) sqlite.exec(readFileSync(new URL(name, migrations), "utf8"));
  const prefix = "organizations/org/meetings/meeting/generations/1/";
  sqlite.exec(`INSERT INTO meeting_heads VALUES ('org','meeting',1,0);
    INSERT INTO meeting_jobs (organization_id, meeting_id, generation, audio_key) VALUES ('org','meeting',1,'${prefix}audio');
    INSERT INTO processing_failures VALUES ('org','meeting',1,'processing_exhausted',5,1000);`);
  class Query {
    values: SQLInputValue[] = [];
    readonly sql: string;
    constructor(sql: string) { this.sql = sql; }
    bind(...values: unknown[]) { this.values = values as SQLInputValue[]; return this; }
    async first<T>() { return (sqlite.prepare(this.sql).get(...this.values) ?? null) as T | null; }
    async all<T>() { return { results: sqlite.prepare(this.sql).all(...this.values) as T[] }; }
    async run() { return { meta: { changes: Number(sqlite.prepare(this.sql).run(...this.values).changes) } }; }
  }
  const sent: typeof JOB[] = [];
  const db = {
    prepare(sql: string) { return new Query(sql); },
    async batch(statements: Query[]) {
      sqlite.exec("BEGIN");
      try {
        const results = statements.map(statement => ({ meta: { changes: Number(sqlite.prepare(statement.sql).run(...statement.values).changes) } }));
        sqlite.exec("COMMIT");
        return results;
      } catch (error) { sqlite.exec("ROLLBACK"); throw error; }
    },
  };
  return {
    sqlite, sent,
    env: {
      JOBS: db, ARTIFACTS: {}, PROCESSING_QUEUE: { async send(job: typeof JOB) { sent.push(job); } },
      INGEST_ADMIN_TOKEN: ADMIN, INGEST_SIGNING_KEY: SIGNING, INGEST_SCHEDULER_TOKEN: SCHEDULER,
    } as any,
  };
}

function request(headers: Record<string, string> = { Authorization: `Bearer ${SCHEDULER}`, "Content-Type": "application/json" }, body: unknown = JOB) {
  return new Request(ENDPOINT, { method: "POST", headers, body: JSON.stringify(body) });
}

test("failed processing can be queued again and clears the failure ledger only after queue acceptance", async () => {
  const f = fixture();
  try {
    const response = await worker.fetch(request(), f.env);
    assert.equal(response.status, 202);
    assert.deepEqual(await response.json(), { status: "queued" });
    assert.deepEqual(f.sent, [JOB]);
    assert.equal(f.sqlite.prepare("SELECT COUNT(*) AS count FROM processing_failures").get()!.count, 0);
    assert.equal((await worker.fetch(request(), f.env)).status, 409);
    assert.equal(f.sent.length, 1);
  } finally { f.sqlite.close(); }
});

test("usage limit failures are retryable after a workspace raises its limit", async () => {
  const f = fixture();
  try {
    f.sqlite.exec("UPDATE processing_failures SET code = 'usage_limit', attempts = 1");
    const response = await worker.fetch(request(), f.env);
    assert.equal(response.status, 202);
    assert.deepEqual(f.sent, [JOB]);
    assert.equal(f.sqlite.prepare("SELECT COUNT(*) AS count FROM processing_failures").get()!.count, 0);
  } finally { f.sqlite.close(); }
});

test("retry rejects busy, finished, tombstoned, deleted and wrong-tenant jobs without sending", async () => {
  const f = fixture();
  try {
    const cases: Array<[string, string]> = [
      ["UPDATE meeting_jobs SET claim_id = 'live', lease_until = 9999999999999", "lease"],
      ["UPDATE meeting_jobs SET state = 'ready', transcript_key = 't', summary_key = 's'", "ready"],
      ["UPDATE meeting_jobs SET tombstoned = 1", "job tombstone"],
      ["UPDATE meeting_heads SET tombstoned = 1", "head tombstone"],
      ["INSERT INTO deleted_meetings VALUES ('org','meeting',1000)", "deleted"],
    ];
    for (const [mutation] of cases) {
      f.sqlite.exec("DELETE FROM deleted_meetings; UPDATE meeting_jobs SET claim_id = NULL, lease_until = NULL, tombstoned = 0, state = 'pending'; UPDATE meeting_heads SET tombstoned = 0; INSERT OR IGNORE INTO processing_failures VALUES ('org','meeting',1,'processing_exhausted',5,1000)");
      f.sqlite.exec(mutation);
      for (const job of [JOB, { ...JOB, organizationId: "other" }, { ...JOB, generation: 2 }]) {
        const response = await worker.fetch(request(undefined, job), f.env);
        assert.equal(response.status, 409);
      }
    }
    assert.equal(f.sent.length, 0);
    f.sqlite.exec("DELETE FROM deleted_meetings; UPDATE meeting_jobs SET claim_id = 'old', lease_until = 1;");
    const expired = await worker.fetch(request(), f.env);
    assert.equal(expired.status, 202);
    assert.deepEqual(f.sent, [JOB]);
  } finally { f.sqlite.close(); }
});

test("retry authenticates with the scheduler token and validates its request", async () => {
  const f = fixture();
  try {
    const valid = { Authorization: `Bearer ${SCHEDULER}`, "Content-Type": "application/json" };
    assert.equal((await worker.fetch(request({ "Content-Type": "application/json" }), f.env)).status, 401);
    assert.equal((await worker.fetch(request({ ...valid, Authorization: `Bearer ${"x".repeat(32)}` }), f.env)).status, 401);
    assert.equal((await worker.fetch(new Request(ENDPOINT, { method: "GET", headers: valid }), f.env)).status, 405);
    assert.equal((await worker.fetch(new Request(`${ENDPOINT}?x=1`, { method: "POST", headers: valid, body: JSON.stringify(JOB) }), f.env)).status, 400);
    assert.equal((await worker.fetch(request({ ...valid, "Content-Type": "text/plain" }), f.env)).status, 415);
    for (const body of [{ ...JOB, extra: true }, { ...JOB, generation: 0 }, { ...JOB, generation: 1.5 }, { ...JOB, meetingId: "../x" }, { ...JOB, organizationId: 1 }]) {
      assert.equal((await worker.fetch(request(valid, body), f.env)).status, 400);
    }
    assert.equal(f.sent.length, 0);
    for (const env of [
      { ...f.env, INGEST_SCHEDULER_TOKEN: undefined },
      { ...f.env, INGEST_SCHEDULER_TOKEN: "short" },
      { ...f.env, INGEST_SCHEDULER_TOKEN: ADMIN },
      { ...f.env, INGEST_ADMIN_TOKEN: SIGNING },
    ]) {
      assert.equal((await worker.fetch(request(), env)).status, 503);
    }
  } finally { f.sqlite.close(); }
});

test("queue failure keeps the failure ledger and reports unavailability so a retry is safe", async () => {
  const f = fixture();
  try {
    f.env.PROCESSING_QUEUE = { async send() { throw new Error("private queue failure"); } };
    const failed = await worker.fetch(request(), f.env);
    assert.equal(failed.status, 503);
    assert.ok(!(await failed.text()).includes("private queue failure"));
    assert.equal(f.sqlite.prepare("SELECT COUNT(*) AS count FROM processing_failures").get()!.count, 1);
    f.env.PROCESSING_QUEUE = { async send(job: typeof JOB) { f.sent.push(job); } };
    assert.equal((await worker.fetch(request(), f.env)).status, 202);
    assert.deepEqual(f.sent, [JOB]);
  } finally { f.sqlite.close(); }
});
