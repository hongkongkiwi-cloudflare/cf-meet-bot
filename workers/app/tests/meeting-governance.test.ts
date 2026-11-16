import assert from "node:assert/strict";
import test from "node:test";
import type { TestContext } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { getRetentionPolicy, requestMeetingDeletion, saveRetentionPolicy, sweepMeetingDeletions, sweepRetention } from "../src/meeting-governance.ts";
import type { GovernanceEnv } from "../src/meeting-governance.ts";
import type { AuthSession } from "../src/auth.ts";
import type { Database, Statement } from "../src/runtime.ts";

const NOW = 2_000_000_000_000, DAY = 86400_000;
const auth = { userId: "user", organizationId: "org", role: "owner" } as AuthSession;
const base = "organizations/org/meetings/meeting/";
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
    try { const result = []; for (const query of queries) result.push(await query.run()); sqlite.exec("COMMIT"); return result; }
    catch (error) { sqlite.exec("ROLLBACK"); throw error; }
  } };
  sqlite.exec("INSERT INTO users VALUES ('user','sub','owner@example.test',1); INSERT INTO organizations VALUES ('org','Workspace','user'); INSERT INTO organizations VALUES ('other','Other',NULL); INSERT INTO memberships VALUES ('org','user','owner')");
  const objects = new Set([`${base}generations/1/audio`, `${base}generations/1/transcript.json`, `${base}generations/1/summary.json`]);
  const calls: string[] = [];
  let stop = true, failDelete = false, malicious = false;
  const env: GovernanceEnv = {
    JOBS: db,
    async stopCapture() {
      calls.push("stop");
      assert.equal(sqlite.prepare("SELECT count(*) AS n FROM deleted_meetings").get()!.n, 1);
      assert.equal(sqlite.prepare("SELECT tombstoned FROM meeting_heads").get()!.tombstoned, 1);
      return stop;
    },
    ARTIFACTS: {
      async list(options) { calls.push("list"); assert.equal(options.prefix, base); assert.equal(options.limit, 1000); return { objects: [...objects].map(key => ({ key })).concat(malicious ? [{ key: "organizations/other/meetings/secret/audio" }] : []), truncated: false }; },
      async delete(keys) { calls.push("delete"); if (failDelete) throw new Error("private provider response"); for (const key of typeof keys === "string" ? [keys] : keys) { assert.ok(key.startsWith(base)); objects.delete(key); } },
    },
  };
  function seed(created = NOW) {
    sqlite.exec(`INSERT INTO meeting_heads VALUES ('org','meeting',1,0);
      INSERT INTO meeting_jobs (organization_id,meeting_id,generation,state,audio_key,transcript_key,summary_key,created_at)
      VALUES ('org','meeting',1,'ready','${base}generations/1/audio','${base}generations/1/transcript.json','${base}generations/1/summary.json',${created});
      INSERT INTO calendar_events (organization_id,id,google_event_id,title,start_time,end_time,meet_url,status,synced_at,capture_enabled)
      VALUES ('org','meeting','google','Private title','start','end','https://meet.google.com/abc-defg-hij','confirmed',1,1);
      INSERT INTO meeting_settings VALUES ('org','meeting',NULL,'Private prompt',NULL)`);
  }
  const job = () => sqlite.prepare("SELECT * FROM delete_jobs").get()!;
  return { env, sqlite, objects, calls, seed, job, stop(value: boolean) { stop = value; }, failDelete(value: boolean) { failDelete = value; }, malicious(value: boolean) { malicious = value; } };
}

test("deletion commits tombstones before stop, preserves claims, is idempotent, then scrubs metadata", async t => {
  const f = fixture(t); f.seed();
  f.sqlite.exec(`UPDATE meeting_jobs SET claim_id = 'processor', lease_until = ${NOW + 1000}`);
  assert.deepEqual(await requestMeetingDeletion(f.env, auth, "meeting"), { id: "meeting", status: "deleting" });
  assert.equal(f.sqlite.prepare("SELECT lease_until FROM meeting_jobs").get()!.lease_until, NOW + 1000);
  assert.equal(f.sqlite.prepare("SELECT capture_enabled FROM calendar_events").get()!.capture_enabled, 0);
  await requestMeetingDeletion(f.env, auth, "meeting");
  assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM delete_jobs").get()!.n, 1);
  assert.deepEqual(await sweepMeetingDeletions(f.env), { examined: 1, completed: 0, pending: 1 });
  assert.ok(!f.calls.includes("list"));
  t.mock.timers.tick(60_000);
  assert.deepEqual(await sweepMeetingDeletions(f.env), { examined: 1, completed: 1, pending: 0 });
  assert.equal(f.objects.size, 0); assert.equal(f.job().status, "deleted");
  assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM meeting_jobs").get()!.n, 0);
  assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM calendar_events").get()!.n, 0);
  assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM meeting_settings").get()!.n, 0);
  assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM deleted_meetings").get()!.n, 1);
  assert.deepEqual(await requestMeetingDeletion(f.env, auth, "meeting"), { id: "meeting", status: "deleted" });
});

test("failed stop keeps storage untouched and failed deletion retries without publishing deleted", async t => {
  const f = fixture(t); f.seed(); f.stop(false);
  await requestMeetingDeletion(f.env, auth, "meeting");
  await sweepMeetingDeletions(f.env);
  assert.equal(f.job().status, "stop_pending"); assert.deepEqual(f.calls, ["stop", "stop"]);
  t.mock.timers.tick(60_000); f.stop(true); f.failDelete(true);
  await sweepMeetingDeletions(f.env);
  assert.equal(f.job().status, "cleaning"); assert.equal(f.job().last_error, "storage_retry"); assert.equal(f.job().deleted_at, null);
  assert.ok(!JSON.stringify(f.job()).includes("private provider response"));
  t.mock.timers.tick(60_000); f.failDelete(false);
  assert.equal((await sweepMeetingDeletions(f.env)).completed, 1);
});

test("malicious list rejects the entire page before deletion; late writes are reconciled repeatedly", async t => {
  const f = fixture(t); f.seed(); await requestMeetingDeletion(f.env, auth, "meeting"); f.malicious(true);
  await sweepMeetingDeletions(f.env); assert.ok(!f.calls.includes("delete")); assert.notEqual(f.job().status, "deleted");
  t.mock.timers.tick(60_000); f.malicious(false); await sweepMeetingDeletions(f.env);
  for (let i = 0; i < 2; i++) {
    f.objects.add(`${base}generations/1/late`); t.mock.timers.tick(300_000);
    assert.equal((await sweepMeetingDeletions(f.env)).completed, 1); assert.equal(f.objects.size, 0);
  }
  f.objects.add(`${base}generations/1/late`); f.stop(false); t.mock.timers.tick(300_000);
  await sweepMeetingDeletions(f.env); assert.equal(f.job().status, "stop_pending"); assert.equal(f.job().deleted_at, null); assert.equal(f.objects.size, 1);
});

test("membership comes from DB; members read policy but cannot configure or delete other tenants", async t => {
  const f = fixture(t); f.seed();
  f.sqlite.exec("UPDATE memberships SET role = 'member'");
  assert.deepEqual(await getRetentionPolicy(f.env, auth), { audioDays: 7, resultDays: 90 });
  await assert.rejects(saveRetentionPolicy(f.env, auth, { audioDays: 1, resultDays: 2 }));
  await assert.rejects(requestMeetingDeletion(f.env, auth, "meeting"));
  f.sqlite.exec("UPDATE memberships SET role = 'admin'");
  await assert.rejects(requestMeetingDeletion(f.env, { ...auth, organizationId: "other" }, "meeting"));
  await assert.rejects(requestMeetingDeletion(f.env, auth, "../meeting"));
  for (const value of [-1, 3651, 0.5, "7", null]) await assert.rejects(saveRetentionPolicy(f.env, auth, { audioDays: value, resultDays: 90 }));
  await assert.rejects(saveRetentionPolicy(f.env, auth, { audioDays: 1, resultDays: 90, externalUrl: "https://example.test" }));
  assert.deepEqual(await saveRetentionPolicy(f.env, auth, { audioDays: 0, resultDays: 3650 }), { audioDays: 0, resultDays: 3650 });
  assert.deepEqual(f.calls, []);
});

test("audio retention deletes only canonical ready audio; legacy dates never expire", async t => {
  const f = fixture(t); f.seed(0);
  assert.equal((await sweepRetention(f.env)).examined, 0);
  f.sqlite.exec(`UPDATE meeting_jobs SET created_at = ${NOW - 8 * DAY}, claim_id = 'active', lease_until = ${NOW + 1000}`);
  assert.equal((await sweepRetention(f.env)).pending, 1); assert.equal(f.objects.size, 3);
  t.mock.timers.tick(60_000); assert.equal((await sweepRetention(f.env)).completed, 1);
  assert.equal(f.objects.size, 2); assert.ok(!f.objects.has(`${base}generations/1/audio`));
  assert.equal(f.sqlite.prepare("SELECT audio_deleted_at FROM meeting_jobs").get()!.audio_deleted_at, NOW + 60_000);
  assert.equal((await sweepRetention(f.env)).examined, 0);
});

test("result retention queues whole deletion internally and unsafe audio references never reach storage", async t => {
  const f = fixture(t); f.seed(NOW - 8 * DAY);
  f.sqlite.exec("UPDATE meeting_jobs SET audio_key = 'organizations/other/meetings/secret/audio'");
  assert.equal((await sweepRetention(f.env)).pending, 1); assert.deepEqual(f.calls, []);
  f.sqlite.exec(`UPDATE meeting_jobs SET created_at = ${NOW - 91 * DAY}`);
  assert.equal((await sweepRetention(f.env)).pending, 1);
  assert.equal(f.job().status, "stop_pending"); assert.deepEqual(f.calls, []);
  assert.equal((await sweepMeetingDeletions(f.env)).completed, 1);
});
