import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { SQLInputValue } from "node:sqlite";
import { D1ChunkIngestionRepository } from "../src/chunk-repository.ts";
import { D1IngestionRepository } from "../src/ingestion-repository.ts";
import type { IngestionD1Binding, IngestionD1Statement } from "../src/ingestion-repository.ts";
import type { ChunkCaptureAttempt, ChunkClaim, ChunkReceipt } from "../src/chunk-ingestion.ts";
import type { AudioManifestV1 } from "../src/audio-manifest.ts";
import type { CaptureAttempt } from "../src/ingestion-contract.ts";

const RUN = "123e4567-e89b-42d3-a456-426614174000";
const LEGACY_RUN = "123e4567-e89b-42d3-a456-426614174001";
const NOW = 1_800_000_000_000;
const TTL = 24 * 60 * 60 * 1000;
const SHA = "a".repeat(64);
const OTHER = "b".repeat(64);
const DAY = 86400000;

function fixture(preserveLegacy = false) {
  const db = new DatabaseSync(":memory:");
  const directory = new URL("../migrations/", import.meta.url);
  for (const migration of readdirSync(directory).filter(name => name.endsWith(".sql")).sort()) {
    db.exec(readFileSync(new URL(migration, directory), "utf8"));
    if (preserveLegacy && migration === "0011_governance_recovery.sql") {
      db.prepare(`INSERT INTO capture_attempts
        (run_id,organization_id,meeting_id,generation,token_hash,expires_at,max_bytes,checksum,accepted)
        VALUES (?, 'local-org', ?, 1, ?, ?, 20971520, ?, 1)`).run(LEGACY_RUN, LEGACY_RUN, OTHER, NOW + TTL, SHA);
      db.prepare(`INSERT INTO processing_outbox (run_id,organization_id,meeting_id,generation,created_at)
        VALUES (?, 'local-org', ?, 1, ?)`).run(LEGACY_RUN, LEGACY_RUN, NOW);
    }
  }
  db.exec("PRAGMA foreign_keys = ON; INSERT INTO organizations (id,name) VALUES ('local-org','Local'),('other','Other')");
  let failAt = -1;
  let lastBatchSize = 0;
  const statements = new WeakMap<IngestionD1Statement, () => { meta: { changes: number } }>();
  const binding: IngestionD1Binding = {
    prepare(sql) {
      let args: SQLInputValue[] = [];
      const execute = () => ({ meta: { changes: Number(db.prepare(sql).run(...args).changes) } });
      const statement: IngestionD1Statement = {
        bind(...values) { args = values as SQLInputValue[]; return statement; },
        async first<T>() { return (db.prepare(sql).get(...args) ?? null) as T | null; },
        async all<T>() { return { results: db.prepare(sql).all(...args) as T[] }; },
        async run() { return execute(); },
      };
      statements.set(statement, execute); return statement;
    },
    async batch(batch) {
      lastBatchSize = batch.length;
      db.exec("BEGIN IMMEDIATE");
      try {
        const results = batch.map((statement, index) => {
          if (index === failAt) throw new Error("injected chunk batch failure");
          return statements.get(statement)!();
        });
        db.exec("COMMIT"); return results;
      } catch (error) { db.exec("ROLLBACK"); throw error; }
    },
  };
  let sequence = 0;
  const uuid = () => `claim-${++sequence}`;
  const repository = new D1ChunkIngestionRepository(binding, uuid);
  const scheduled = new D1ChunkIngestionRepository(binding, uuid, true);
  const legacy = new D1IngestionRepository(binding, uuid);
  const value: ChunkCaptureAttempt = {
    runId: RUN, meetingId: RUN, organizationId: "local-org", generation: 1,
    tokenHash: "c".repeat(64), expiresAt: NOW + TTL,
    maxChunkBytes: 20_971_520, maxTotalSamples: 172_800_000, maxChunks: 18, current: true, tombstoned: false,
  };
  const count = (table: string) => Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()!.n);
  const parent = () => db.prepare("SELECT * FROM capture_attempts WHERE run_id = ?").get(RUN)!;
  return { db, binding, repository, scheduled, legacy, value, count, parent,
    failAt(index: number) { failAt = index; }, batchSize() { return lastBatchSize; } };
}
type Fixture = ReturnType<typeof fixture>;
function receipt(seq = 0): ChunkReceipt {
  return { seq, startSample: seq * 2, sampleCount: 2, wavBytes: 48, sha256: seq ? OTHER : SHA };
}
function manifest(chunks = [receipt()], runId = RUN): AudioManifestV1 {
  return { version: 1, runId, format: { encoding: "pcm_s16le", sampleRate: 16000, channels: 1 },
    totalSamples: chunks.reduce((sum, chunk) => sum + chunk.sampleCount, 0), chunks: structuredClone(chunks) };
}
function acquired(result: ChunkClaim): string {
  assert.equal(result.status, "acquired");
  if (result.status !== "acquired") throw new Error("expected acquired claim");
  return result.claimId;
}
function legacyValue(value: ChunkCaptureAttempt): CaptureAttempt {
  return { runId: value.runId, organizationId: value.organizationId, meetingId: value.meetingId,
    generation: value.generation, tokenHash: value.tokenHash, expiresAt: value.expiresAt,
    maxBytes: 20_971_520, current: true, tombstoned: false };
}
async function accept(f: Fixture, chunks = [receipt()], scheduled = false) {
  const repository = scheduled ? f.scheduled : f.repository;
  assert.deepEqual(await repository.register(f.value), f.value);
  for (const chunk of chunks) {
    const id = acquired(await repository.claimChunk(f.value, chunk, NOW));
    assert.equal(await repository.completeChunk(f.value, id, chunk, NOW), true);
    await repository.release(f.value, id);
  }
  return manifest(chunks);
}
function unpublished(f: Fixture) {
  assert.equal(f.count("meeting_jobs"), 0); assert.equal(f.count("meeting_heads"), 0);
  assert.equal(f.count("processing_outbox"), 0); assert.equal(f.parent().accepted, 0);
}
function schedule(f: Fixture) {
  f.value = { ...f.value, meetingId: "calendar-meeting", generation: 3, scheduleId: "schedule-1", expiresAt: NOW + 45 * 60_000 };
  const start = new Date(NOW - 15 * 60_000).toISOString();
  const end = new Date(NOW + 30 * 60_000).toISOString();
  f.db.exec(`INSERT INTO oauth_connections (organization_id,provider,encrypted_tokens,version)
    VALUES ('local-org','google','fixture-encrypted','connection-1');
    INSERT INTO capture_policies VALUES ('local-org',1,'bot@example.test',1,4)`);
  f.db.prepare(`INSERT INTO calendar_events
    (organization_id,id,google_event_id,title,start_time,end_time,meet_url,status,synced_at,
     attendees_json,connection_version,capture_enabled,capture_revision)
    VALUES ('local-org','calendar-meeting','event-1','Fixture',?,?,'https://meet.google.com/aaa-bbbb-ccc',
      'confirmed',?,'[{"email":"bot@example.test","responseStatus":"accepted"}]','connection-1',1,2)`).run(start, end, NOW);
  f.db.prepare(`INSERT INTO capture_schedules
    (id,organization_id,meeting_id,revision,policy_revision,connection_version,event_start,meet_url,due_at,status,run_id,generation,created_at,dispatched_at)
    VALUES ('schedule-1','local-org','calendar-meeting',2,4,'connection-1',?,'https://meet.google.com/aaa-bbbb-ccc',?, 'dispatched',?,3,?,?)`)
    .run(start, NOW, RUN, NOW, NOW);
  f.db.prepare("INSERT INTO capture_run_bindings VALUES (?, 'local-org','calendar-meeting',3,'schedule-1')").run(RUN);
}

test("chunk registration preserves immutable 24-hour identity and additive legacy/outbox compatibility", async t => {
  t.mock.method(Date, "now", () => NOW);
  const f = fixture(true);
  try {
    assert.deepEqual(await f.repository.register(f.value), f.value);
    assert.deepEqual(await f.repository.register({ ...f.value, expiresAt: NOW + TTL + DAY, tokenHash: OTHER, maxChunks: 1 }), f.value);
    assert.deepEqual(await f.repository.authorize(RUN, f.value.tokenHash), f.value);
    assert.equal(await f.repository.authorize(RUN, OTHER), null);
    assert.equal(f.db.prepare("SELECT format FROM capture_attempts WHERE run_id = ?").get(LEGACY_RUN)!.format, "legacy");
    assert.equal(f.parent().format, "chunked-v1");
    assert.equal(f.count("processing_outbox"), 1);
    assert.deepEqual(f.db.prepare("PRAGMA foreign_key_check").all(), []);
    assert.ok(f.db.prepare("PRAGMA foreign_key_list(processing_outbox)").all().some(row => row.table === "capture_attempts"));
    const old = legacyValue(f.value);
    assert.equal(await f.legacy.register(old), null, "legacy cannot downgrade a chunked run");
    assert.equal(await f.legacy.authorize(RUN, old.tokenHash), null);
    assert.equal((await f.legacy.claimUpload(old, SHA, NOW)).status, "stale");
    assert.equal(await f.legacy.completeUpload(old, "not-owner", SHA, NOW), false);
    const chunkId = acquired(await f.repository.claimChunk(f.value, receipt(), NOW));
    const pinned = f.parent();
    await f.legacy.releaseUpload(old, chunkId);
    assert.deepEqual(f.parent(), pinned, "legacy release cannot clear a chunk-format lease");
    assert.equal(await f.legacy.completeUpload(old, chunkId, SHA, NOW), false);
    await f.repository.release(f.value, chunkId);
    assert.equal(await f.repository.register({ ...f.value, runId: LEGACY_RUN, meetingId: LEGACY_RUN, tokenHash: OTHER }), null,
      "chunk registration cannot upgrade a legacy run");
    assert.equal(await f.repository.authorize(LEGACY_RUN, OTHER), null);
    f.db.prepare("UPDATE capture_attempts SET expires_at = ? WHERE run_id = ?").run(NOW, RUN);
    const retry = await f.repository.register({ ...f.value, expiresAt: NOW + TTL });
    assert.ok(retry === null || retry.expiresAt === NOW, "an expired run may be returned for 410 but never renewed");
    assert.equal(f.parent().expires_at, NOW);
  } finally { f.db.close(); }
});

test("chunk metadata is pinned before acceptance, parent leases are exclusive, and expired owners cannot finish", async t => {
  t.mock.method(Date, "now", () => NOW);
  const f = fixture();
  try {
    assert.deepEqual(await f.repository.register(f.value), f.value);
    const first = acquired(await f.repository.claimChunk(f.value, receipt(), NOW));
    assert.equal(f.count("capture_chunks"), 1); assert.equal(f.parent().claim_id, first);
    assert.equal((await f.repository.claimChunk(f.value, receipt(), NOW)).status, "busy");
    assert.equal((await f.repository.claimChunk(f.value, receipt(1), NOW)).status, "busy");
    assert.notEqual((await f.repository.claimManifest(f.value, manifest(), NOW)).status, "acquired");
    assert.equal(await f.repository.completeChunk(f.value, first, { ...receipt(), sha256: OTHER }, NOW), false);
    await f.repository.release(f.value, first);
    for (const changed of [{ sha256: OTHER }, { startSample: 1 }, { sampleCount: 3, wavBytes: 50 }, { wavBytes: 50 }]) {
      assert.equal((await f.repository.claimChunk(f.value, { ...receipt(), ...changed }, NOW)).status, "conflict");
    }
    const replacement = acquired(await f.repository.claimChunk(f.value, receipt(), NOW));
    const next = acquired(await f.repository.claimChunk(f.value, receipt(), NOW + 60_001));
    await f.repository.release(f.value, replacement);
    assert.equal(f.parent().claim_id, next);
    assert.equal(await f.repository.completeChunk(f.value, first, receipt(), NOW + 60_002), false);
    assert.equal(await f.repository.completeChunk(f.value, replacement, receipt(), NOW + 60_002), false);
    assert.equal(await f.repository.completeChunk(f.value, next, receipt(), NOW + 60_002), true);
    await f.repository.release(f.value, next);
    assert.equal((await f.repository.claimChunk(f.value, receipt(), NOW + 60_003)).status, "duplicate");
    assert.equal((await f.repository.claimChunk(f.value, { ...receipt(), sha256: OTHER }, NOW + 60_003)).status, "conflict");
    unpublished(f);
    f.db.prepare("DELETE FROM capture_attempts WHERE run_id = ?").run(RUN);
    assert.equal(f.count("capture_chunks"), 0, "chunk receipts cascade with the parent");
  } finally { f.db.close(); }
});

test("manifest claims require every exact accepted receipt and keep the digest pinned after release", async t => {
  t.mock.method(Date, "now", () => NOW);
  for (const kind of ["missing", "extra", "unaccepted", "checksum", "metadata", "valid"] as const) {
    const f = fixture();
    try {
      const body = await accept(f, [receipt(), receipt(1)]);
      if (kind === "missing") body.chunks.pop(), body.totalSamples = 2;
      if (kind === "extra") body.chunks.push(receipt(2)), body.totalSamples = 6;
      if (kind === "unaccepted") {
        const id = acquired(await f.repository.claimChunk(f.value, receipt(2), NOW));
        await f.repository.release(f.value, id);
        body.chunks.push(receipt(2)); body.totalSamples = 6;
      }
      if (kind === "checksum") body.chunks[1].sha256 = SHA;
      if (kind === "metadata") { body.chunks[1].sampleCount = 3; body.chunks[1].wavBytes = 50; body.totalSamples = 5; }
      if (kind !== "valid") {
        assert.equal((await f.repository.claimManifest(f.value, body, NOW)).status, "conflict", kind);
      } else {
        const id = acquired(await f.repository.claimManifest(f.value, body, NOW));
        assert.equal(f.parent().claim_id, id);
        assert.equal((await f.repository.claimChunk(f.value, receipt(2), NOW)).status, "busy");
        assert.equal((await f.repository.claimManifest(f.value, body, NOW)).status, "busy");
        assert.equal(await f.repository.completeChunk(f.value, id, receipt(), NOW), false, "manifest lease is not a chunk lease");
        assert.equal(await f.repository.completeManifest(f.value, id, manifest([receipt()]), NOW), false);
        await f.repository.release(f.value, id);
        assert.equal((await f.repository.claimManifest(f.value, manifest([receipt()]), NOW)).status, "conflict");
        assert.equal((await f.repository.claimChunk(f.value, receipt(2), NOW)).status, "busy", "a pinned manifest cannot gain more chunks");
        const retry = acquired(await f.repository.claimManifest(f.value, body, NOW));
        assert.equal(await f.repository.completeManifest(f.value, retry, body, NOW + 60_000), false, "an expired manifest lease cannot publish");
        const replacement = acquired(await f.repository.claimManifest(f.value, body, NOW + 60_001));
        await f.repository.release(f.value, retry);
        assert.equal(f.parent().claim_id, replacement);
        assert.equal(await f.repository.completeManifest(f.value, retry, body, NOW + 60_002), false);
      }
      unpublished(f);
    } finally { f.db.close(); }
  }
});

test("manifest completion atomically admits one job/outbox and snapshots retention, rolling back every batch fault", async t => {
  t.mock.method(Date, "now", () => NOW);
  let batchSize = 0;
  for (const policy of [null, { audio: 0, results: 2 }]) {
    const f = fixture();
    try {
      if (policy) f.db.prepare("INSERT INTO retention_policies VALUES ('local-org',?,?,?)").run(policy.audio, policy.results, NOW);
      const body = await accept(f);
      const id = acquired(await f.repository.claimManifest(f.value, body, NOW));
      assert.equal(await f.repository.completeManifest(f.value, id, body, NOW), true);
      batchSize = f.batchSize(); assert.ok(batchSize > 0, "admission uses a D1 transaction");
      assert.equal(f.parent().accepted, 1);
      assert.equal(f.count("meeting_heads"), 1); assert.equal(f.count("meeting_jobs"), 1); assert.equal(f.count("processing_outbox"), 1);
      const job = f.db.prepare("SELECT * FROM meeting_jobs").get()!;
      assert.equal(job.audio_key, `organizations/local-org/meetings/${RUN}/generations/1/audio/manifest.json`);
      assert.equal(job.created_at, NOW); assert.equal(job.audio_expires_at, NOW + (policy?.audio ?? 7) * DAY);
      assert.equal(job.results_expires_at, NOW + (policy?.results ?? 90) * DAY);
      const outbox = f.db.prepare("SELECT * FROM processing_outbox").get()!;
      assert.equal(outbox.run_id, RUN); assert.equal(outbox.organization_id, "local-org");
      assert.equal(outbox.meeting_id, RUN); assert.equal(outbox.generation, 1); assert.equal(outbox.sent_at, null);
      assert.equal((await f.repository.claimManifest(f.value, body, NOW)).status, "duplicate");
      assert.equal(await f.repository.completeManifest(f.value, id, body, NOW), false);
      f.db.prepare("INSERT OR REPLACE INTO retention_policies VALUES ('local-org',100,100,?)").run(NOW + 1);
      assert.deepEqual(f.db.prepare("SELECT * FROM meeting_jobs").get(), job, "retention is an admission snapshot");
      assert.deepEqual(f.db.prepare("PRAGMA foreign_key_check").all(), []);
    } finally { f.db.close(); }
  }
  for (let fault = 0; fault < batchSize; fault++) {
    const f = fixture();
    try {
      const body = await accept(f); const id = acquired(await f.repository.claimManifest(f.value, body, NOW));
      const before = f.parent(); f.failAt(fault);
      await assert.rejects(f.repository.completeManifest(f.value, id, body, NOW), /injected chunk batch failure/);
      assert.deepEqual(f.parent(), before, `parent rollback at statement ${fault}`); unpublished(f);
      f.failAt(-1); assert.equal(await f.repository.completeManifest(f.value, id, body, NOW), true);
    } finally { f.db.close(); }
  }
});

const fences: Array<[string, (f: Fixture) => void]> = [
  ["current", f => { f.db.exec("UPDATE capture_attempts SET current = 0"); }],
  ["tombstone", f => { f.db.exec("UPDATE capture_attempts SET tombstoned = 1"); }],
  ["expiry", f => { f.db.prepare("UPDATE capture_attempts SET expires_at = ?").run(NOW); }],
  ["deletion ledger", f => { f.db.prepare("INSERT INTO deleted_meetings VALUES ('local-org',?,?)").run(f.value.meetingId, NOW); }],
  ["head generation", f => { f.db.prepare("INSERT INTO meeting_heads VALUES ('local-org',?,2,0)").run(f.value.meetingId); }],
  ["head tombstone", f => { f.db.prepare("INSERT INTO meeting_heads VALUES ('local-org',?,1,1)").run(f.value.meetingId); }],
  ["job tombstone", f => { f.db.prepare("INSERT INTO meeting_jobs (organization_id,meeting_id,generation,tombstoned,audio_key) VALUES ('local-org',?,1,1,'fixture')").run(f.value.meetingId); }],
];
test("every persisted liveness fence blocks registration, authorization, claims, completion and revoke", async t => {
  t.mock.method(Date, "now", () => NOW);
  for (const [name, mutate] of fences) {
    for (const stage of ["chunk", "manifest"] as const) {
      const f = fixture();
      try {
        const body = await accept(f);
        const id = acquired(stage === "chunk" ? await f.repository.claimChunk(f.value, receipt(1), NOW)
          : await f.repository.claimManifest(f.value, body, NOW));
        mutate(f);
        const before = f.parent(); const jobs = f.count("meeting_jobs"); const heads = f.count("meeting_heads");
        const authorized = await f.repository.authorize(RUN, f.value.tokenHash);
        assert.ok(!authorized || !authorized.current || authorized.tombstoned || authorized.expiresAt <= NOW, name);
        const registered = await f.repository.register(f.value);
        if (name === "expiry") assert.ok(registered === null || registered.expiresAt <= NOW);
        else assert.equal(registered, null, name);
        assert.equal((await f.repository.claimChunk(f.value, receipt(1), NOW)).status, "stale", name);
        assert.equal((await f.repository.claimManifest(f.value, body, NOW)).status, "stale", name);
        assert.equal(stage === "chunk" ? await f.repository.completeChunk(f.value, id, receipt(1), NOW)
          : await f.repository.completeManifest(f.value, id, body, NOW), false, `${name}:${stage}`);
        assert.equal(await f.repository.revoke(f.value, NOW), false, name);
        assert.deepEqual(f.parent(), before); assert.equal(f.count("meeting_jobs"), jobs); assert.equal(f.count("meeting_heads"), heads);
        assert.equal(f.count("processing_outbox"), 0);
      } finally { f.db.close(); }
    }
  }
});

test("scheduled identity is trusted and all lifecycle/consent changes block mapped fallback and in-flight acceptance", async t => {
  t.mock.method(Date, "now", () => NOW);
  const changes: Array<[string, string]> = [
    ["cancelled", "UPDATE capture_schedules SET status = 'cancelled'"],
    ["invalidated", "UPDATE capture_schedules SET status = 'invalidated'"],
    ["event cancelled", "UPDATE calendar_events SET status = 'cancelled'"],
    ["capture disabled", "UPDATE calendar_events SET capture_enabled = 0"],
    ["event revision", "UPDATE calendar_events SET capture_revision = capture_revision + 1"],
    ["start changed", "UPDATE calendar_events SET start_time = '2030-01-01T00:00:00.000Z'"],
    ["meet changed", "UPDATE calendar_events SET meet_url = 'https://meet.google.com/ddd-eeee-fff'"],
    ["connection changed", "UPDATE oauth_connections SET version = 'connection-2'"],
    ["event connection changed", "UPDATE calendar_events SET connection_version = 'connection-2'"],
    ["policy disabled", "UPDATE capture_policies SET enabled = 0"],
    ["consent withdrawn", "UPDATE capture_policies SET consent_acknowledged = 0"],
    ["policy revision", "UPDATE capture_policies SET revision = revision + 1"],
    ["bot declined", `UPDATE calendar_events SET attendees_json = '[{"email":"bot@example.test","responseStatus":"declined"}]'`],
    ["bot removed", "UPDATE calendar_events SET attendees_json = '[]'"],
  ];
  const initial = fixture();
  try {
    schedule(initial);
    const identity = { organizationId: "local-org", meetingId: "calendar-meeting", generation: 3, scheduleId: "schedule-1", expiresAt: initial.value.expiresAt };
    assert.deepEqual(await initial.scheduled.scheduledIdentity(RUN), identity);
    assert.equal(await initial.scheduled.scheduledIdentity(LEGACY_RUN), null);
    assert.equal(await initial.scheduled.register({ ...initial.value, scheduleId: undefined, meetingId: RUN, generation: 1 }), null);
    assert.equal(await initial.scheduled.register({ ...initial.value, generation: 4 }), null);
    assert.equal(await initial.scheduled.register({ ...initial.value, scheduleId: "forged" }), null);
    assert.equal(await initial.scheduled.register({ ...initial.value, expiresAt: initial.value.expiresAt + DAY }), null);
    assert.deepEqual(await initial.scheduled.register(initial.value), initial.value);
    initial.db.prepare("UPDATE capture_schedules SET dispatched_at = ?").run(NOW - TTL);
    assert.equal((await initial.scheduled.scheduledIdentity(RUN))?.expiresAt, NOW, "scheduled expiry is capped by dispatch plus 24 hours");
  } finally { initial.db.close(); }
  for (const [name, sql] of changes) {
    const blocked = fixture();
    try {
      schedule(blocked);
      assert.ok(await blocked.scheduled.scheduledIdentity(RUN));
      blocked.db.exec(sql);
      assert.equal(await blocked.scheduled.register(blocked.value), null, `${name}:new scheduled admission`);
      assert.equal(await blocked.scheduled.register({ ...blocked.value, scheduleId: undefined, meetingId: RUN, generation: 1 }), null,
        `${name}:mapped run cannot become unscheduled`);
      assert.equal(blocked.count("capture_attempts"), 0);
    } finally { blocked.db.close(); }
    for (const stage of ["chunk", "manifest"] as const) {
      const f = fixture();
      try {
        schedule(f); const body = await accept(f, [receipt()], true);
        const id = acquired(stage === "chunk" ? await f.scheduled.claimChunk(f.value, receipt(1), NOW)
          : await f.scheduled.claimManifest(f.value, body, NOW));
        f.db.exec(sql);
        assert.equal(await f.scheduled.scheduledIdentity(RUN), null, name);
        assert.equal(await f.scheduled.register(f.value), null, name);
        assert.equal(await f.scheduled.register({ ...f.value, scheduleId: undefined, meetingId: RUN, generation: 1 }), null, `${name}:fallback`);
        const authorized = await f.scheduled.authorize(RUN, f.value.tokenHash);
        assert.ok(!authorized || !authorized.current || authorized.tombstoned, name);
        assert.equal((await f.scheduled.claimChunk(f.value, receipt(1), NOW)).status, "stale", name);
        assert.equal((await f.scheduled.claimManifest(f.value, body, NOW)).status, "stale", name);
        assert.equal(stage === "chunk" ? await f.scheduled.completeChunk(f.value, id, receipt(1), NOW)
          : await f.scheduled.completeManifest(f.value, id, body, NOW), false, name);
        assert.equal(await f.scheduled.revoke(f.value, NOW), false, name); unpublished(f);
      } finally { f.db.close(); }
    }
  }
});

test("revoke preserves active parent leases and forged identity or stale claims cannot mutate a run", async t => {
  t.mock.method(Date, "now", () => NOW);
  for (const stage of ["chunk", "manifest"] as const) {
    const f = fixture();
    try {
      const body = await accept(f);
      const id = acquired(stage === "chunk" ? await f.repository.claimChunk(f.value, receipt(1), NOW)
        : await f.repository.claimManifest(f.value, body, NOW));
      const before = f.parent();
      for (const changed of [{ tokenHash: OTHER }, { organizationId: "other" }, { meetingId: LEGACY_RUN }, { generation: 2 }]) {
        const forged = { ...f.value, ...changed };
        assert.equal((await f.repository.claimChunk(forged, receipt(1), NOW)).status, "stale");
        assert.equal((await f.repository.claimManifest(forged, body, NOW)).status, "stale");
        assert.equal(await f.repository.completeChunk(forged, id, receipt(1), NOW), false);
        assert.equal(await f.repository.completeManifest(forged, id, body, NOW), false);
        assert.equal(await f.repository.revoke(forged, NOW), false);
        await f.repository.release(forged, id); assert.deepEqual(f.parent(), before);
      }
      assert.equal(await f.repository.completeChunk(f.value, "wrong-owner", receipt(1), NOW), false);
      assert.equal(await f.repository.completeManifest(f.value, "wrong-owner", body, NOW), false);
      assert.equal(await f.repository.revoke(f.value, NOW), true);
      const revoked = f.parent(); assert.equal(revoked.current, 0); assert.equal(revoked.tombstoned, 1);
      assert.equal(revoked.claim_id, before.claim_id); assert.equal(revoked.claim_until, before.claim_until);
      assert.equal(await f.repository.register(f.value), null);
      assert.equal((await f.repository.claimChunk(f.value, receipt(1), NOW)).status, "stale");
      assert.equal((await f.repository.claimManifest(f.value, body, NOW)).status, "stale");
      assert.equal(await f.repository.completeChunk(f.value, id, receipt(1), NOW), false);
      assert.equal(await f.repository.completeManifest(f.value, id, body, NOW), false);
      unpublished(f); await f.repository.release(f.value, id);
      assert.equal(f.parent().claim_id, null); assert.equal(f.parent().tombstoned, 1);
    } finally { f.db.close(); }
  }
});
