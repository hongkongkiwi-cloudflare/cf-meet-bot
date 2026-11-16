import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { SQLInputValue } from "node:sqlite";
import { D1JobRepository } from "../src/repository.ts";
import type { D1Statement } from "../src/repository.ts";
import { validateJob } from "../src/validation.ts";
import worker from "../src/index.ts";

const job = { organizationId: "org", meetingId: "meeting", generation: 1 };
const prefix = "organizations/org/meetings/meeting/generations/1/";
function fixture() {
  const db = new DatabaseSync(":memory:");
  const directory = new URL("../migrations/", import.meta.url);
  for (const migration of readdirSync(directory).filter(name => name.endsWith(".sql")).sort()) db.exec(readFileSync(new URL(migration, directory), "utf8"));
  db.prepare("INSERT INTO meeting_heads VALUES (?, ?, ?, 0)").run("org", "meeting", 1);
  db.prepare("INSERT INTO meeting_jobs (organization_id, meeting_id, generation, audio_key) VALUES (?, ?, ?, ?)").run("org", "meeting", 1, `${prefix}audio`);
  let now = 1000;
  let sequence = 0;
  const binding = { prepare(sql: string) {
    let args: SQLInputValue[] = [];
    const statement: D1Statement = {
      bind(...values) { args = values as SQLInputValue[]; return statement; },
      async first<T>() { return (db.prepare(sql).get(...args) ?? null) as T | null; },
      async run() { return { meta: { changes: Number(db.prepare(sql).run(...args).changes) } }; },
    };
    return statement;
  } };
  const repository = new D1JobRepository(binding, () => now, () => `claim-${++sequence}`);
  return { db, binding, repository, expire() { now += 900_001; } };
}
test("actual SQLite migration and lease CAS exclude concurrent claims and fence expired replacements", async () => {
  const f = fixture();
  try {
    const first = (await f.repository.claim(job))!;
    assert.equal(await f.repository.claim(job), null);
    assert.equal(await f.repository.isCurrent(job, first.claimId), true);
    f.expire();
    assert.equal(await f.repository.isCurrent(job, first.claimId), false);
    const next = (await f.repository.claim(job))!;
    assert.notEqual(next.claimId, first.claimId);
    await f.repository.release(job, first.claimId);
    assert.equal(await f.repository.isCurrent(job, next.claimId), true);
    assert.equal(await f.repository.saveTranscript(job, first.claimId, `${prefix}transcript.json`), false);
    assert.equal(await f.repository.saveTranscript(job, next.claimId, `${prefix}transcript.json`), true);
    assert.equal(await f.repository.markReady(job, next.claimId, { transcriptKey: `${prefix}transcript.json`, summaryKey: `${prefix}summary.json` }), true);
    await f.repository.release(job, next.claimId);
    assert.equal((await f.repository.claim(job))?.state, "ready");
  } finally { f.db.close(); }
});
test("head generation, tombstones and tenant identity fence publication and missing deliveries", async () => {
  for (const update of ["UPDATE meeting_heads SET tombstoned = 1", "UPDATE meeting_heads SET generation = 2", "UPDATE meeting_jobs SET tombstoned = 1", "INSERT INTO deleted_meetings VALUES ('org','meeting',1)"]) {
    const f = fixture();
    try {
      const claim = (await f.repository.claim(job))!;
      f.db.exec(update);
      assert.equal(await f.repository.isCurrent(job, claim.claimId), false);
      assert.equal(await f.repository.saveTranscript(job, claim.claimId, `${prefix}transcript.json`), false);
      assert.equal((await f.repository.claim(job))?.tombstoned, true);
      assert.equal((await f.repository.claim({ ...job, organizationId: "other" }))?.tombstoned, true);
    } finally { f.db.close(); }
  }
});
test("corrupt persisted artifact keys reject claims and release their leases", async () => {
  for (const update of ["UPDATE meeting_jobs SET audio_key = 'other-tenant/audio'", "UPDATE meeting_jobs SET transcript_key = 'other-generation/transcript.json'"]) {
    const f = fixture();
    try {
      f.db.exec(update);
      await assert.rejects(f.repository.claim(job), /Corrupt meeting artifact references/);
      assert.equal(f.db.prepare("SELECT claim_id FROM meeting_jobs").get()?.claim_id, null);
    } finally { f.db.close(); }
  }
});
test("exhaustion ledger upserts safe metadata and fences deleted or ready generations", async () => {
  const f = fixture();
  try {
    await f.repository.recordExhausted(job, 6);
    await f.repository.recordExhausted(job, 5);
    const failure = f.db.prepare("SELECT * FROM processing_failures").get()!;
    assert.equal(failure.code, "processing_exhausted");
    assert.equal(failure.attempts, 6);
    assert.deepEqual(Object.keys(failure).sort(), ["attempts", "code", "generation", "meeting_id", "organization_id", "recorded_at"]);
    f.db.exec("DELETE FROM processing_failures; UPDATE meeting_heads SET tombstoned = 1");
    await f.repository.recordExhausted(job, 5);
    assert.equal(f.db.prepare("SELECT COUNT(*) AS count FROM processing_failures").get()?.count, 0);
    f.db.exec(`UPDATE meeting_heads SET tombstoned = 0; UPDATE meeting_jobs SET state = 'ready', transcript_key = '${prefix}transcript.json', summary_key = '${prefix}summary.json'`);
    await f.repository.recordExhausted(job, 5);
    assert.equal(f.db.prepare("SELECT COUNT(*) AS count FROM processing_failures").get()?.count, 0);
  } finally { f.db.close(); }
});
test("final queue failure persists exhaustion without acknowledging or invoking providers", async () => {
  const f = fixture();
  try {
    f.db.exec("UPDATE meeting_jobs SET audio_key = 'corrupt'");
    let retries = 0;
    await worker.queue({ messages: [{ body: job, attempts: 5, ack() { assert.fail("failed job must reach DLQ"); }, retry() { retries++; } }] }, {
      JOBS: f.binding,
      ARTIFACTS: { async get() { assert.fail("corrupt job must not read objects"); }, async put() { assert.fail("corrupt job must not write objects"); } },
      AI: { async run() { assert.fail("corrupt job must not infer"); } }, DEEPGRAM_API_KEY: "unused",
    });
    assert.equal(retries, 1);
    assert.equal(f.db.prepare("SELECT code FROM processing_failures").get()?.code, "processing_exhausted");
  } finally { f.db.close(); }
});
test("queue identifiers must be strings, not regex-coerced JSON values", () => {
  for (const value of [undefined, null, 123]) {
    assert.throws(() => validateJob({ ...job, organizationId: value } as unknown as typeof job));
    assert.throws(() => validateJob({ ...job, meetingId: value } as unknown as typeof job));
  }
});
