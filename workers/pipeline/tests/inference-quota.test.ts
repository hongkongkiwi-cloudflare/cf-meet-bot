import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import type { SQLInputValue } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { D1InferenceQuota, QuotaExceededError } from "../src/quota.ts";
import { D1JobRepository } from "../src/repository.ts";
import type { D1Binding, D1Statement } from "../src/repository.ts";
import { processMeeting } from "../src/pipeline.ts";
import worker from "../src/index.ts";

const JOB = { organizationId: "org", meetingId: "meeting", generation: 1 };
const PREFIX = "organizations/org/meetings/meeting/generations/1/";

function fixture(limits?: { transcription_seconds: number; summary_requests: number }) {
  const sqlite = new DatabaseSync(":memory:");
  const migrations = new URL("../migrations/", import.meta.url);
  for (const name of readdirSync(migrations).filter(name => name.endsWith(".sql")).sort()) sqlite.exec(readFileSync(new URL(name, migrations), "utf8"));
  sqlite.exec(`INSERT INTO users VALUES ('owner','owner-sub','owner@example.test',1);
    INSERT INTO organizations VALUES ('org','Fixture workspace','owner');`);
  if (limits) sqlite.prepare("INSERT INTO usage_limits VALUES ('org', ?, ?, ?, ?)").run(limits.transcription_seconds, limits.transcription_seconds, limits.summary_requests, 1000);
  const db: D1Binding = {
    prepare(sql: string): D1Statement {
      let args: SQLInputValue[] = [];
      const statement: D1Statement = {
        bind(...values) { args = values as SQLInputValue[]; return statement; },
        async first<T>() { return (sqlite.prepare(sql).get(...args) ?? null) as T | null; },
        async run() { return { meta: { changes: Number(sqlite.prepare(sql).run(...args).changes) } }; },
      };
      return statement;
    },
  };
  return { sqlite, db };
}

test("inference quota reserves once per job phase, enforces monthly limits and settles status", async () => {
  const f = fixture({ transcription_seconds: 5, summary_requests: 0 });
  try {
    const now = Date.parse("2031-01-15T12:00:00Z");
    const quota = new D1InferenceQuota(f.db, () => now);
    assert.equal(await quota.reserve(JOB, "transcription_seconds", 3), true);
    assert.equal(await quota.reserve(JOB, "transcription_seconds", 3), true);
    await assert.rejects(quota.reserve(JOB, "transcription_seconds", 4), /conflicts/);
    const row = () => f.sqlite.prepare("SELECT actor_user_id, month, kind, units, status FROM usage_operations").get()!;
    assert.deepEqual({ ...row() }, { actor_user_id: null, month: "2031-01", kind: "transcription_seconds", units: 3, status: "reserved" });
    await quota.settle(JOB, "transcription_seconds", "succeeded");
    assert.equal(row().status, "succeeded");
    assert.equal(await quota.reserve(JOB, "summary_requests", 1), false);
    assert.equal(f.sqlite.prepare("SELECT COUNT(*) AS count FROM usage_operations").get()!.count, 1);
    assert.equal(await quota.reserve({ ...JOB, meetingId: "other" }, "transcription_seconds", 3), false);
    assert.equal(await quota.reserve({ ...JOB, organizationId: "ghost" }, "summary_requests", 1), true);
    // A new month starts from zero usage under the same limit.
    const nextMonth = new D1InferenceQuota(f.db, () => Date.parse("2031-02-01T00:00:00Z"));
    assert.equal(await nextMonth.reserve({ ...JOB, meetingId: "february" }, "transcription_seconds", 3), true);
    assert.equal(f.sqlite.prepare("SELECT COUNT(*) AS count FROM usage_operations WHERE actor_user_id IS NULL").get()!.count, 2);
  } finally { f.sqlite.close(); }
});

test("inference quota applies conservative defaults when no limit row exists", async () => {
  const f = fixture();
  try {
    const quota = new D1InferenceQuota(f.db);
    assert.equal(await quota.reserve(JOB, "transcription_seconds", 360000), true);
    assert.equal(await quota.reserve({ ...JOB, meetingId: "second" }, "transcription_seconds", 1), false);
    assert.equal(await quota.reserve(JOB, "summary_requests", 1), true);
    await assert.rejects(quota.reserve(JOB, "transcription_seconds", 0), /Invalid inference usage reservation/);
  } finally { f.sqlite.close(); }
});

function meetingFixture(limits?: { transcription_seconds: number; summary_requests: number }) {
  const f = fixture(limits);
  f.sqlite.exec(`INSERT INTO meeting_heads VALUES ('org','meeting',1,0);
    INSERT INTO meeting_jobs (organization_id, meeting_id, generation, audio_key) VALUES ('org','meeting',1,'${PREFIX}audio');`);
  return f;
}

function storedBytes(bytes: Uint8Array) {
  return { size: bytes.byteLength, contentType: "audio/wav", async arrayBuffer(): Promise<ArrayBuffer> { return new Uint8Array(bytes).buffer as ArrayBuffer; } };
}

test("quota exhaustion blocks transcription and summary providers before paid calls", async () => {
  const f = meetingFixture({ transcription_seconds: 2, summary_requests: 0 });
  try {
    const repository = new D1JobRepository(f.db);
    const objects = new Map<string, ReturnType<typeof storedBytes>>([[`${PREFIX}audio`, storedBytes(new Uint8Array(96_000))]]);
    const calls: string[] = [];
    const deps = {
      repository,
      storage: { async get(key: string) { return objects.get(key) ?? null; }, async put(key: string, object: { body: Uint8Array; contentType: string }) { objects.set(key, storedBytes(object.body)); } },
      quota: new D1InferenceQuota(f.db),
      transcriber: { async transcribe() { calls.push("transcribe"); return { segments: [{ id: "s1", startMs: 0, endMs: 1000, text: "hello", speaker: null }] }; } },
      summarizer: { async summarize() { calls.push("summarize"); return JSON.stringify({ overview: "ok", decisions: [], actions: [] }); } },
    };
    // 96,000 bytes is 3 seconds at 16 kHz mono 16-bit, above the 2-second limit.
    await assert.rejects(processMeeting(JOB, deps), (error: unknown) => error instanceof QuotaExceededError);
    assert.deepEqual(calls, []);
    // Raise the transcription limit so transcription runs, persists, and settles; summary stays blocked.
    f.sqlite.exec("UPDATE usage_limits SET transcription_seconds = 100");
    await assert.rejects(processMeeting(JOB, deps), (error: unknown) => error instanceof QuotaExceededError);
    assert.deepEqual(calls, ["transcribe"]);
    const operations = () => f.sqlite.prepare("SELECT kind, units, status FROM usage_operations ORDER BY kind").all().map(row => ({ ...row }));
    assert.deepEqual(operations(), [{ kind: "transcription_seconds", units: 3, status: "succeeded" }]);
    // With summary capacity restored, the persisted transcript is reused without another paid transcription.
    f.sqlite.exec("UPDATE usage_limits SET summary_requests = 10");
    assert.deepEqual(await processMeeting(JOB, deps), { status: "ready" });
    assert.deepEqual(calls, ["transcribe", "summarize"]);
    assert.deepEqual(operations(), [
      { kind: "summary_requests", units: 1, status: "succeeded" },
      { kind: "transcription_seconds", units: 3, status: "succeeded" },
    ]);
  } finally { f.sqlite.close(); }
});

test("queue records quota exhaustion as a retryable usage_limit failure and acknowledges the delivery", async () => {
  const f = meetingFixture({ transcription_seconds: 0, summary_requests: 1000 });
  try {
    let acked = false;
    let retried = 0;
    await worker.queue({ messages: [{ body: JOB, attempts: 1, ack() { acked = true; }, retry() { retried++; } }] }, {
      JOBS: f.db,
      ARTIFACTS: { async get(key: string) { return key.endsWith("/audio") ? storedBytes(new Uint8Array(10)) : null; }, async put() { assert.fail("quota exhaustion must not write objects"); } },
      AI: { async run() { assert.fail("quota exhaustion must not invoke AI"); } }, DEEPGRAM_API_KEY: "unused",
    } as any);
    assert.equal(acked, true);
    assert.equal(retried, 0);
    const failure = f.sqlite.prepare("SELECT code, attempts FROM processing_failures").get()!;
    assert.deepEqual({ ...failure }, { code: "usage_limit", attempts: 1 });
    assert.equal(f.sqlite.prepare("SELECT COUNT(*) AS count FROM usage_operations").get()!.count, 0);
  } finally { f.sqlite.close(); }
});
