import assert from "node:assert/strict";
import test from "node:test";
import type { TestContext } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { requestMeetingDeletion, sweepMeetingDeletions, sweepOrphanAttempts, sweepRetention } from "../src/meeting-governance.ts";
import type { GovernanceEnv } from "../src/meeting-governance.ts";
import type { AuthSession } from "../src/auth.ts";
import type { Database, Statement } from "../src/runtime.ts";

const NOW = 2_000_000_000_000, DAY = 86400_000;
const auth = { userId: "user", organizationId: "org", role: "owner" } as AuthSession;
const base = "organizations/org/meetings/meeting/";
const audio = `${base}generations/1/audio`;
const transcript = `${base}generations/1/transcript.json`;
const summary = `${base}generations/1/summary.json`;
const unrelated = "organizations/other/meetings/meeting/generations/1/audio";

function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const sqlite = new DatabaseSync(":memory:");
  t.after(() => sqlite.close());
  const migrations = new URL("../../pipeline/migrations/", import.meta.url);
  for (const name of readdirSync(migrations).filter(n => n.endsWith(".sql")).sort()) sqlite.exec(readFileSync(new URL(name, migrations), "utf8"));
  class Query implements Statement {
    values: unknown[] = [];
    readonly sql: string;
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
  sqlite.exec(`INSERT INTO users VALUES ('user','sub','owner@example.test',1);
    INSERT INTO organizations VALUES ('org','Workspace','user');
    INSERT INTO memberships VALUES ('org','user','owner');
    INSERT INTO meeting_heads VALUES ('org','meeting',1,0);
    INSERT INTO meeting_jobs (organization_id,meeting_id,generation,state,audio_key,transcript_key,summary_key,created_at)
    VALUES ('org','meeting',1,'ready','${audio}','${transcript}','${summary}',${NOW - 8 * DAY})`);
  const objects = new Set([audio, transcript, summary, unrelated]);
  const deletedKeys: string[] = [];
  let stop = true, failDelete = false;
  let afterDelete: (() => void | Promise<void>) | undefined;
  const env: GovernanceEnv = {
    JOBS: db,
    async stopCapture() { return stop; },
    ARTIFACTS: {
      async list(options) {
        assert.equal(options.prefix, base);
        return { objects: [...objects].filter(key => key.startsWith(options.prefix)).map(key => ({ key })), truncated: false };
      },
      async delete(keys) {
        if (failDelete) throw new Error("injected storage failure");
        for (const key of typeof keys === "string" ? [keys] : keys) {
          assert.ok(key.startsWith(base));
          deletedKeys.push(key);
          objects.delete(key);
        }
        await afterDelete?.();
      },
    },
  };
  return {
    env, sqlite, objects, deletedKeys,
    cleanup: () => sqlite.prepare("SELECT * FROM retention_cleanup_jobs WHERE organization_id = 'org' AND meeting_id = 'meeting' AND generation = 1").get()!,
    job: () => sqlite.prepare("SELECT * FROM meeting_jobs WHERE organization_id = 'org' AND meeting_id = 'meeting' AND generation = 1").get()!,
    deletion: () => sqlite.prepare("SELECT * FROM delete_jobs WHERE organization_id = 'org' AND meeting_id = 'meeting'").get()!,
    stop(value: boolean) { stop = value; },
    failDelete(value: boolean) { failDelete = value; },
    afterDelete(callback?: () => void | Promise<void>) { afterDelete = callback; },
  };
}

test("retention resumes incomplete cleanup after D1 finalization fails following audio erasure", async t => {
  const f = fixture(t);
  f.sqlite.exec(`CREATE TEMP TRIGGER fail_retention_finalize BEFORE UPDATE OF completed_at ON retention_cleanup_jobs
    WHEN NEW.completed_at IS NOT NULL BEGIN SELECT RAISE(ABORT, 'injected retention finalize failure'); END`);
  // A failed finalization may reject or report pending, but must never publish completion.
  const first = await sweepRetention(f.env).catch(error => {
    assert.match(String(error.message), /injected retention finalize failure/);
    return null;
  });
  if (first) assert.equal(first.completed, 0);
  assert.equal(f.objects.has(audio), false);
  assert.equal(f.cleanup().completed_at, null);
  f.sqlite.exec("DROP TRIGGER fail_retention_finalize");

  t.mock.timers.tick(60_000);
  assert.deepEqual(await sweepRetention(f.env), { examined: 1, completed: 1, pending: 0 });
  assert.equal(f.cleanup().completed_at, NOW + 60_000);
  assert.notEqual(f.job().audio_deleted_at, null);
  assert.deepEqual([...f.objects].sort(), [transcript, summary, unrelated].sort());
  assert.ok(f.deletedKeys.every(key => key === audio));
  const deletes = f.deletedKeys.length;
  assert.deepEqual(await sweepRetention(f.env), { examined: 0, completed: 0, pending: 0 });
  assert.equal(f.deletedKeys.length, deletes);
});

test("retention does not complete zero-change audio bookkeeping after an unowned concurrent tombstone", async t => {
  const f = fixture(t);
  f.afterDelete(() => {
    f.sqlite.exec("UPDATE meeting_jobs SET tombstoned = 1 WHERE organization_id = 'org' AND meeting_id = 'meeting'");
  });
  const result = await sweepRetention(f.env);
  assert.equal(f.objects.has(audio), false);
  assert.equal(f.job().tombstoned, 1);
  assert.equal(f.job().audio_deleted_at, null);
  assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM deleted_meetings").get()!.n, 0);
  assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM delete_jobs").get()!.n, 0);
  assert.deepEqual(result, { examined: 1, completed: 0, pending: 1 });
  assert.equal(f.cleanup().completed_at, null);
  assert.deepEqual([...f.objects].sort(), [transcript, summary, unrelated].sort());

  f.afterDelete();
  f.sqlite.exec("UPDATE meeting_jobs SET tombstoned = 0 WHERE organization_id = 'org' AND meeting_id = 'meeting'");
  t.mock.timers.tick(60_000);
  assert.deepEqual(await sweepRetention(f.env), { examined: 1, completed: 1, pending: 0 });
  assert.notEqual(f.job().audio_deleted_at, null);
  assert.notEqual(f.cleanup().completed_at, null);
});

test("audio cleanup waits for active writes and retries storage failure without deleting results", async t => {
  const f = fixture(t);
  f.sqlite.exec(`UPDATE meeting_jobs SET claim_id = 'processor', lease_until = ${NOW + 1000}`);
  assert.deepEqual(await sweepRetention(f.env), { examined: 1, completed: 0, pending: 1 });
  assert.deepEqual(f.deletedKeys, []);
  assert.equal(f.objects.has(audio), true);
  assert.equal(f.job().audio_deleted_at, null);
  assert.equal(f.cleanup().completed_at, null);
  assert.equal(f.cleanup().last_error, "write_pending");

  t.mock.timers.tick(60_000);
  f.failDelete(true);
  assert.deepEqual(await sweepRetention(f.env), { examined: 1, completed: 0, pending: 1 });
  assert.equal(f.objects.has(audio), true);
  assert.equal(f.job().audio_deleted_at, null);
  assert.equal(f.cleanup().completed_at, null);
  assert.equal(f.cleanup().last_error, "storage_retry");
  assert.equal(JSON.stringify(f.cleanup()).includes("injected storage failure"), false);

  f.failDelete(false);
  t.mock.timers.tick(60_000);
  assert.deepEqual(await sweepRetention(f.env), { examined: 1, completed: 1, pending: 0 });
  assert.deepEqual(f.deletedKeys, [audio]);
  assert.equal(f.job().audio_deleted_at, NOW + 120_000);
  assert.equal(f.cleanup().completed_at, NOW + 120_000);
  assert.equal(f.cleanup().last_error, null);
  assert.deepEqual([...f.objects].sort(), [transcript, summary, unrelated].sort());
  assert.deepEqual(await sweepRetention(f.env), { examined: 0, completed: 0, pending: 0 });
});

for (const failure of ["stop", "storage"] as const) {
  test(`deletion preserves first completion time when late-write reconciliation hits ${failure} failure`, async t => {
    const f = fixture(t);
    await requestMeetingDeletion(f.env, auth, "meeting");
    assert.deepEqual(await sweepMeetingDeletions(f.env), { examined: 1, completed: 1, pending: 0 });
    assert.equal(f.deletion().status, "deleted");
    assert.equal(f.deletion().deleted_at, NOW);
    assert.deepEqual([...f.objects], [unrelated]);

    const late = `${base}generations/1/late`;
    f.objects.add(late);
    t.mock.timers.tick(300_000);
    if (failure === "stop") f.stop(false); else f.failDelete(true);
    assert.deepEqual(await sweepMeetingDeletions(f.env), { examined: 1, completed: 0, pending: 1 });
    assert.equal(f.deletion().status, failure === "stop" ? "stop_pending" : "cleaning");
    assert.equal(f.deletion().last_error, failure === "stop" ? "stop_pending" : "storage_retry");
    assert.equal(f.objects.has(late), true);
    assert.equal(f.deletion().deleted_at, null);
    assert.equal(f.deletion().first_deleted_at, NOW);
    assert.deepEqual(await requestMeetingDeletion(f.env, auth, "meeting"), { id: "meeting", status: "deleting" });

    f.stop(true); f.failDelete(false);
    t.mock.timers.tick(60_000);
    assert.deepEqual(await sweepMeetingDeletions(f.env), { examined: 1, completed: 1, pending: 0 });
    assert.equal(f.deletion().status, "deleted");
    assert.equal(f.deletion().last_error, null);
    assert.equal(f.deletion().deleted_at, NOW + 360_000);
    assert.equal(f.deletion().first_deleted_at, NOW);
    assert.deepEqual([...f.objects], [unrelated]);
    assert.deepEqual(await requestMeetingDeletion(f.env, auth, "meeting"), { id: "meeting", status: "deleted" });
  });
}

test("orphan attempt sweep erases expired unaccepted audio and leaves owned, live and deletion-fenced attempts", async t => {
  const f = fixture(t);
  f.sqlite.prepare(`INSERT INTO capture_attempts (run_id, organization_id, meeting_id, generation, token_hash, expires_at, max_bytes, format, max_total_samples, max_chunks)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    "11111111-1111-4111-8111-111111111111", "org", "meeting", 5, "a".repeat(64), NOW - 2 * DAY, 20971520, "chunked-v1", 172800000, 18);
  f.sqlite.prepare(`INSERT INTO capture_attempts (run_id, organization_id, meeting_id, generation, token_hash, expires_at, max_bytes, format, max_total_samples, max_chunks)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    "22222222-2222-4222-8222-222222222222", "org", "meeting", 6, "b".repeat(64), NOW + DAY, 20971520, "chunked-v1", 172800000, 18);
  f.sqlite.prepare(`INSERT INTO capture_attempts (run_id, organization_id, meeting_id, generation, token_hash, expires_at, max_bytes, format, max_total_samples, max_chunks)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    "33333333-3333-4333-8333-333333333333", "org", "gone", 1, "c".repeat(64), NOW - 2 * DAY, 20971520, "chunked-v1", 172800000, 18);
  f.sqlite.prepare(`INSERT INTO capture_attempts (run_id, organization_id, meeting_id, generation, token_hash, expires_at, max_bytes, format, max_total_samples, max_chunks)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    "44444444-4444-4444-8444-444444444444", "org", "live", 1, "d".repeat(64), NOW - 2 * DAY, 20971520, "legacy", null, null);
  f.sqlite.prepare("UPDATE capture_attempts SET accepted = 1, checksum = ? WHERE run_id = ?").run("d".repeat(64), "44444444-4444-4444-8444-444444444444");
  f.sqlite.prepare("INSERT INTO deleted_meetings VALUES (?, ?, ?)").run("org", "gone", NOW - 3 * DAY);
  const orphan = `${base}generations/5/audio/chunks/0.wav`;
  const orphanManifest = `${base}generations/5/audio/manifest.json`;
  const active = `${base}generations/6/audio/chunks/0.wav`;
  const accepted = "organizations/org/meetings/live/generations/1/audio";
  const fenced = "organizations/org/meetings/gone/generations/1/audio/chunks/0.wav";
  f.objects.add(orphan); f.objects.add(orphanManifest); f.objects.add(active); f.objects.add(accepted); f.objects.add(fenced);
  const inner = f.env.ARTIFACTS;
  f.env.ARTIFACTS = { ...inner,
    async list(options) { return { objects: [...f.objects].filter(key => key.startsWith(options.prefix)).map(key => ({ key })), truncated: false }; },
    async delete(keys) { return inner.delete(typeof keys === "string" ? [keys] : keys); },
  };
  const progress = () => f.sqlite.prepare("SELECT completed_at, last_error FROM retention_cleanup_jobs WHERE organization_id = 'org' AND meeting_id = 'meeting' AND generation = 5").get()!;
  f.failDelete(true);
  assert.deepEqual(await sweepOrphanAttempts(f.env), { examined: 1, completed: 0, pending: 1 });
  assert.equal(f.objects.has(orphan), true);
  assert.equal(f.objects.has(orphanManifest), true);
  const retired = f.sqlite.prepare("SELECT tombstoned, current FROM capture_attempts WHERE run_id = ?").get("11111111-1111-4111-8111-111111111111")!;
  assert.deepEqual({ tombstoned: Number(retired.tombstoned), current: Number(retired.current) }, { tombstoned: 1, current: 0 });
  assert.equal(progress().completed_at, null);
  assert.equal(progress().last_error, "storage_retry");

  f.failDelete(false);
  t.mock.timers.tick(60_000);
  assert.deepEqual(await sweepOrphanAttempts(f.env), { examined: 1, completed: 1, pending: 0 });
  assert.equal(f.objects.has(orphan), false);
  assert.equal(f.objects.has(orphanManifest), false);
  assert.equal(f.objects.has(active), true);
  assert.equal(f.objects.has(accepted), true);
  assert.equal(f.objects.has(fenced), true);
  assert.notEqual(progress().completed_at, null);
  assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM capture_attempts").get()!.n, 4);
  assert.deepEqual(await sweepOrphanAttempts(f.env), { examined: 0, completed: 0, pending: 0 });
});

test("results expiry defers to a live processing lease and resumes once processing stops", async t => {
  const f = fixture(t);
  f.sqlite.prepare("UPDATE meeting_jobs SET state = 'transcribed', claim_id = 'processor', lease_until = ?, results_expires_at = ? WHERE organization_id = 'org' AND meeting_id = 'meeting' AND generation = 1")
    .run(NOW + 60_000, NOW - 1000);
  f.sqlite.prepare("INSERT INTO processing_failures (organization_id, meeting_id, generation, code, attempts, recorded_at) VALUES ('org', 'meeting', 1, 'processing_exhausted', 5, ?)")
    .run(NOW - 2000);
  assert.deepEqual(await sweepRetention(f.env), { examined: 0, completed: 0, pending: 0 });
  assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM deleted_meetings").get()!.n, 0);
  assert.equal(f.job().tombstoned, 0);

  t.mock.timers.tick(120_000);
  assert.deepEqual(await sweepRetention(f.env), { examined: 1, completed: 0, pending: 1 });
  assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM deleted_meetings").get()!.n, 1);
  assert.equal(f.job().tombstoned, 1);
  assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM delete_jobs").get()!.n, 1);
});

test("orphan cleanup admits a bounded backlog per sweep and drains it across sweeps", async t => {
  const f = fixture(t);
  for (let gen = 10; gen < 22; gen++) {
    f.sqlite.prepare(`INSERT INTO capture_attempts (run_id, organization_id, meeting_id, generation, token_hash, expires_at, max_bytes, format, max_total_samples, max_chunks)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'chunked-v1', 172800000, 18)`)
      .run(`00000000-0000-4000-8000-0000000000${gen}`, "org", "meeting", gen, "a".repeat(64), NOW - 2 * DAY, 20971520);
  }
  const inner = f.env.ARTIFACTS;
  f.env.ARTIFACTS = { ...inner,
    async list(options) { return { objects: [...f.objects].filter(key => key.startsWith(options.prefix)).map(key => ({ key })), truncated: false }; },
    async delete(keys) { return inner.delete(typeof keys === "string" ? [keys] : keys); },
  };
  const first = await sweepOrphanAttempts(f.env);
  assert.deepEqual(first, { examined: 10, completed: 10, pending: 0 });
  assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM retention_cleanup_jobs WHERE completed_at IS NOT NULL").get()!.n, 10);
  t.mock.timers.tick(300_000);
  assert.deepEqual(await sweepOrphanAttempts(f.env), { examined: 2, completed: 2, pending: 0 });
  assert.deepEqual(await sweepOrphanAttempts(f.env), { examined: 0, completed: 0, pending: 0 });
  assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM capture_attempts").get()!.n, 12);
});