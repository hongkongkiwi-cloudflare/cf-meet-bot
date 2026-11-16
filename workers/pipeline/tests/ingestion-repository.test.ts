import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { SQLInputValue } from "node:sqlite";
import { D1IngestionRepository } from "../src/ingestion-repository.ts";
import type { IngestionD1Binding, IngestionD1Statement } from "../src/ingestion-repository.ts";
import { CAPTURE_ATTEMPT_TTL_MS, MAX_CAPTURE_AUDIO_BYTES, handleIngestion } from "../src/ingestion-contract.ts";
import type { CaptureAttempt, IngestionDependencies } from "../src/ingestion-contract.ts";
import { captureHash, captureToken } from "../src/ingestion.ts";
import { D1ProcessingOutbox } from "../src/outbox.ts";
import { R2PrivateStorage } from "../src/storage.ts";
import { D1JobRepository } from "../src/repository.ts";
import { processMeeting } from "../src/pipeline.ts";
import type { MeetingJob } from "../src/contracts.ts";
import worker from "../src/index.ts";

const RUN = "123e4567-e89b-42d3-a456-426614174000";
const ADMIN = "local-admin-secret-at-least-32-bytes";
const SIGNING = "local-signing-key-at-least-32-bytes";
const NOW = 1_800_000_000_000;
const CHECKSUM = "a".repeat(64);
const OTHER = "b".repeat(64);
function fixture() {
  const db = new DatabaseSync(":memory:");
  const directory = new URL("../migrations/", import.meta.url);
  for (const migration of readdirSync(directory).filter(name => name.endsWith(".sql")).sort()) {
    db.exec(readFileSync(new URL(migration, directory), "utf8"));
  }
  db.exec("INSERT INTO organizations (id,name) VALUES ('local-org','Local'),('other','Other')");
  let failAt = -1;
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
      statements.set(statement, execute);
      return statement;
    },
    async batch(batch) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const results = batch.map((statement, index) => {
          if (index === failAt) throw new Error("injected batch failure");
          return statements.get(statement)!();
        });
        db.exec("COMMIT"); return results;
      } catch (error) { db.exec("ROLLBACK"); throw error; }
    },
  };
  let sequence = 0;
  const repository = new D1IngestionRepository(binding, () => `claim-${++sequence}`);
  const value: CaptureAttempt = {
    runId: RUN, meetingId: RUN, organizationId: "local-org", generation: 1, tokenHash: "c".repeat(64),
    expiresAt: NOW + CAPTURE_ATTEMPT_TTL_MS, maxBytes: MAX_CAPTURE_AUDIO_BYTES, current: true, tombstoned: false,
  };
  const count = (table: string) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()!.n;
  return { db, binding, repository, value, count, failAt(index: number) { failAt = index; } };
}
async function claim(f: ReturnType<typeof fixture>, checksum = CHECKSUM) {
  await f.repository.register(f.value);
  const result = await f.repository.claimUpload(f.value, checksum, NOW);
  assert.equal(result.status, "acquired");
  if (result.status !== "acquired") throw new Error("expected acquired claim");
  return result.claimId;
}
function wav() {
  const bytes = new Uint8Array(48); const view = new DataView(bytes.buffer); const enc = new TextEncoder();
  bytes.set(enc.encode("RIFF")); view.setUint32(4, 40, true); bytes.set(enc.encode("WAVEfmt "), 8);
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, 16000, true); view.setUint32(28, 32000, true); view.setUint16(32, 2, true);
  view.setUint16(34, 16, true); bytes.set(enc.encode("data"), 36); view.setUint32(40, 4, true);
  return bytes;
}
test("registration persists immutable identity and expiry and does not resurrect heads or attempts", async () => {
  const f = fixture();
  try {
    assert.deepEqual(await f.repository.register(f.value), f.value);
    assert.deepEqual(await f.repository.register({ ...f.value, expiresAt: NOW + 999999, tokenHash: OTHER }), f.value);
    assert.equal(await f.repository.authorize(RUN, OTHER), null);
    f.db.exec("UPDATE capture_attempts SET tombstoned = 1");
    assert.equal(await f.repository.register(f.value), null);
    f.db.exec("DELETE FROM capture_attempts");
    f.db.prepare("INSERT INTO meeting_heads VALUES (?, ?, 2, 1)").run("local-org", RUN);
    assert.equal(await f.repository.register(f.value), null);
    assert.equal(f.count("capture_attempts"), 0);
  } finally { f.db.close(); }
});
test("claims pin checksum through release and lease expiry and reject late owners", async () => {
  const f = fixture();
  try {
    const first = await claim(f);
    assert.equal((await f.repository.claimUpload(f.value, CHECKSUM, NOW)).status, "busy");
    assert.equal((await f.repository.claimUpload(f.value, OTHER, NOW + 60_001)).status, "conflict");
    const next = await f.repository.claimUpload(f.value, CHECKSUM, NOW + 60_001);
    assert.equal(next.status, "acquired");
    if (next.status !== "acquired") throw new Error("expected replacement");
    await f.repository.releaseUpload(f.value, first);
    assert.equal(await f.repository.completeUpload(f.value, first, CHECKSUM, NOW + 60_002), false);
    assert.equal(await f.repository.completeUpload(f.value, next.claimId, CHECKSUM, NOW + 60_002), true);
    assert.equal((await f.repository.claimUpload(f.value, CHECKSUM, NOW + 60_003)).status, "duplicate");
    assert.equal((await f.repository.claimUpload(f.value, OTHER, NOW + 60_003)).status, "conflict");
    assert.equal(f.count("meeting_jobs"), 1); assert.equal(f.count("processing_outbox"), 1);
  } finally { f.db.close(); }
});
test("released failed writes keep immutable checksum ownership", async () => {
  const f = fixture();
  try {
    const id = await claim(f);
    await f.repository.releaseUpload(f.value, id);
    assert.equal((await f.repository.claimUpload(f.value, OTHER, NOW)).status, "conflict");
    assert.equal((await f.repository.claimUpload(f.value, CHECKSUM, NOW)).status, "acquired");
  } finally { f.db.close(); }
});
test("each D1 batch fault rolls back accepted flag, head, job and outbox", async () => {
  for (const fault of [0, 1, 2, 3, 4]) {
    const f = fixture();
    try {
      const id = await claim(f); f.failAt(fault);
      await assert.rejects(f.repository.completeUpload(f.value, id, CHECKSUM, NOW), /injected batch failure/);
      assert.equal(f.db.prepare("SELECT accepted FROM capture_attempts").get()!.accepted, 0);
      for (const table of ["meeting_heads", "meeting_jobs", "processing_outbox"]) assert.equal(f.count(table), 0);
      f.failAt(-1); assert.equal(await f.repository.completeUpload(f.value, id, CHECKSUM, NOW), true);
    } finally { f.db.close(); }
  }
});
test("final D1 transaction fences expiry, claims, deletion and superseded heads", async () => {
  for (const mutate of [
    (f: ReturnType<typeof fixture>) => f.db.exec("UPDATE capture_attempts SET current = 0"),
    (f: ReturnType<typeof fixture>) => f.db.exec("UPDATE capture_attempts SET tombstoned = 1"),
    (f: ReturnType<typeof fixture>) => f.db.exec(`UPDATE capture_attempts SET expires_at = ${NOW}`),
    (f: ReturnType<typeof fixture>) => f.db.exec(`UPDATE capture_attempts SET claim_until = ${NOW}`),
    (f: ReturnType<typeof fixture>) => f.db.prepare("INSERT INTO meeting_heads VALUES (?, ?, 2, 0)").run("local-org", RUN),
    (f: ReturnType<typeof fixture>) => f.db.prepare("INSERT INTO meeting_heads VALUES (?, ?, 1, 1)").run("local-org", RUN),
  ]) {
    const f = fixture();
    try {
      const id = await claim(f); mutate(f);
      assert.equal(await f.repository.completeUpload(f.value, id, CHECKSUM, NOW), false);
      assert.equal(f.count("meeting_jobs"), 0); assert.equal(f.count("processing_outbox"), 0);
      assert.equal(f.db.prepare("SELECT accepted FROM capture_attempts").get()!.accepted, 0);
    } finally { f.db.close(); }
  }
});
test("outbox send failure and send-before-mark crash are recoverable, with duplicate delivery allowed", async () => {
  const f = fixture();
  try {
    const id = await claim(f); await f.repository.completeUpload(f.value, id, CHECKSUM, NOW);
    let fails = true; let sends = 0;
    const queue = { async send() { if (fails) throw new Error("queue unavailable"); sends++; } };
    const outbox = new D1ProcessingOutbox(f.binding, queue, () => NOW);
    await assert.rejects(outbox.dispatch(RUN));
    assert.equal(f.db.prepare("SELECT sent_at FROM processing_outbox").get()!.sent_at, null);
    fails = false;
    f.db.exec("CREATE TRIGGER fail_mark BEFORE UPDATE ON processing_outbox BEGIN SELECT RAISE(ABORT, 'mark failure'); END");
    await assert.rejects(outbox.dispatch(RUN)); assert.equal(sends, 1);
    f.db.exec("DROP TRIGGER fail_mark");
    await outbox.dispatchPending(); assert.equal(sends, 2);
    await outbox.dispatch(RUN); assert.equal(sends, 2);
  } finally { f.db.close(); }
});
test("cron recovers accepted work after token expiry but never dispatches stale or deleted generations", async () => {
  for (const update of ["", "UPDATE capture_attempts SET current = 0", "UPDATE capture_attempts SET tombstoned = 1", "UPDATE meeting_heads SET generation = 2", "UPDATE meeting_heads SET tombstoned = 1", "UPDATE meeting_jobs SET tombstoned = 1"]) {
    const f = fixture();
    try {
      const id = await claim(f); await f.repository.completeUpload(f.value, id, CHECKSUM, NOW);
      f.db.prepare("UPDATE capture_attempts SET expires_at = ?").run(NOW - 1);
      if (update) f.db.exec(update);
      let sends = 0;
      await worker.scheduled({}, {
        JOBS: f.binding, PROCESSING_QUEUE: { async send() { sends++; } },
        ARTIFACTS: { async get() { return null; }, async put() { return {}; } },
      });
      assert.equal(sends, update ? 0 : 1);
    } finally { f.db.close(); }
  }
});
test("actual SQL and immutable R2 bridge registration, failed dispatch, same capability retry and processing", async () => {
  const f = fixture();
  try {
    const objects = new Map<string, { body: Uint8Array; contentType: string }>();
    let writes = 0;
    const bucket = {
      async get(key: string) {
        const object = objects.get(key);
        return object ? { size: object.body.length, httpMetadata: { contentType: object.contentType }, async arrayBuffer() { return Uint8Array.from(object.body).buffer; } } : null;
      },
      async put(key: string, bytes: Uint8Array, options: { httpMetadata: { contentType: string }; onlyIf: { etagDoesNotMatch: string } }) {
        assert.equal(options.onlyIf.etagDoesNotMatch, "*");
        if (objects.has(key)) return null;
        writes++; objects.set(key, { body: Uint8Array.from(bytes), contentType: options.httpMetadata.contentType }); return {};
      },
    };
    const storage = new R2PrivateStorage(bucket); const queued: MeetingJob[] = []; let fail = true;
    const outbox = new D1ProcessingOutbox(f.binding, { async send(job) { if (fail) throw new Error("private queue failure"); queued.push(job); } }, () => NOW);
    const deps: IngestionDependencies = { adminToken: ADMIN, signingKey: SIGNING, organizationId: "local-org", repository: f.repository, storage, outbox, now: () => NOW };
    const registration = () => new Request("https://local/internal/capture-attempts", { method: "POST", headers: { Authorization: `Bearer ${ADMIN}`, "Content-Type": "application/json" }, body: JSON.stringify({ runId: RUN }) });
    const issuedResponse = await handleIngestion(registration(), deps); assert.equal(issuedResponse.status, 201);
    const issued = await issuedResponse.json() as { token: string; uploadPath: string };
    const persisted = (await f.repository.authorize(RUN, await captureHash(issued.token)))!;
    assert.equal(issued.token, await captureToken(persisted, SIGNING));
    assert.ok(!JSON.stringify(f.db.prepare("SELECT * FROM capture_attempts").get()).includes(issued.token));
    assert.deepEqual(await (await handleIngestion(registration(), deps)).json(), { ...issued, runId: RUN, expiresAt: NOW + CAPTURE_ATTEMPT_TTL_MS });
    const upload = () => new Request(`https://local${issued.uploadPath}`, { method: "PUT", headers: { Authorization: `Bearer ${issued.token}`, "Content-Type": "audio/wav" }, body: wav() });
    assert.equal((await handleIngestion(upload(), deps)).status, 503);
    assert.equal(f.count("meeting_jobs"), 1); assert.equal(f.count("processing_outbox"), 1); assert.equal(writes, 1);
    fail = false; assert.equal((await handleIngestion(upload(), deps)).status, 202);
    assert.equal(writes, 1); assert.equal(queued.length, 1);
    const result = await processMeeting(queued[0], {
      repository: new D1JobRepository(f.binding, () => NOW), storage,
      transcriber: { async transcribe() { return { segments: [{ id: "s1", startMs: 0, endMs: 1, text: "Local test", speaker: null }] }; } },
      summarizer: { async summarize() { return JSON.stringify({ overview: "Local test", decisions: [], actions: [] }); } },
    });
    assert.equal(result.status, "ready"); assert.equal(f.db.prepare("SELECT state FROM meeting_jobs").get()!.state, "ready");
    assert.equal(objects.size, 3);
    assert.equal((await handleIngestion(upload(), { ...deps, now: () => NOW + CAPTURE_ATTEMPT_TTL_MS })).status, 410);
  } finally { f.db.close(); }
});
test("expiry during body read or claim admission returns 410 without writing or publishing", async () => {
  for (const stage of ["read", "claim"] as const) {
    const f = fixture();
    try {
      let now = NOW;
      f.value.tokenHash = await captureHash(await captureToken(f.value, SIGNING));
      await f.repository.register(f.value);
      const token = await captureToken(f.value, SIGNING);
      const repository = {
        register: f.repository.register.bind(f.repository), authorize: f.repository.authorize.bind(f.repository),
        async claimUpload(value: CaptureAttempt, checksum: string, admittedAt: number) {
          if (stage === "claim") {
            now = value.expiresAt;
            return f.repository.claimUpload(value, checksum, now);
          }
          return f.repository.claimUpload(value, checksum, admittedAt);
        },
        completeUpload: f.repository.completeUpload.bind(f.repository), releaseUpload: f.repository.releaseUpload.bind(f.repository),
      };
      const bytes = wav();
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (stage === "read") now = f.value.expiresAt;
          controller.enqueue(bytes); controller.close();
        },
      }, { highWaterMark: 0 });
      const request = new Request(`https://local/internal/capture-attempts/${RUN}/audio`, {
        method: "PUT", headers: { Authorization: `Bearer ${token}`, "Content-Type": "audio/wav" }, body,
        duplex: "half",
      } as RequestInit);
      const response = await handleIngestion(request, {
        adminToken: ADMIN, signingKey: SIGNING, organizationId: "local-org", repository,
        now: () => now, storage: { async put() { assert.fail("expired admission cannot write"); } },
        outbox: { async dispatch() { assert.fail("expired admission cannot dispatch"); } },
      });
      assert.equal(response.status, 410, stage);
      assert.equal(f.count("meeting_jobs"), 0); assert.equal(f.count("processing_outbox"), 0);
    } finally { f.db.close(); }
  }
});
test("deletion ledger fences legacy registration and upload after heads and jobs are cleaned", async () => {
  const f = fixture();
  try {
    const id = await claim(f);
    f.db.prepare("INSERT INTO deleted_meetings VALUES (?, ?, ?)").run("local-org", RUN, NOW);
    assert.equal((await f.repository.authorize(RUN, f.value.tokenHash))?.current, false);
    assert.equal((await f.repository.claimUpload(f.value, CHECKSUM, NOW)).status, "stale");
    assert.equal(await f.repository.completeUpload(f.value, id, CHECKSUM, NOW), false);
    assert.equal(await f.repository.register(f.value), null);
    f.db.exec("DELETE FROM capture_attempts; DELETE FROM meeting_jobs; DELETE FROM meeting_heads");
    assert.equal(await f.repository.register(f.value), null);
    assert.equal(f.count("capture_attempts"), 0);
    assert.equal(f.count("meeting_jobs"), 0);
    assert.equal(f.count("processing_outbox"), 0);
    assert.ok(await f.repository.register({ ...f.value, organizationId: "other" }));
  } finally { f.db.close(); }
});
test("job admission snapshots workspace retention deadlines with default and zero-day policies", async () => {
  for (const policy of [null, { audio: 0, results: 2 }]) {
    const f = fixture();
    try {
      if (policy) f.db.prepare("INSERT INTO retention_policies VALUES ('local-org', ?, ?, ?)").run(policy.audio, policy.results, NOW);
      const id = await claim(f);
      assert.equal(await f.repository.completeUpload(f.value, id, CHECKSUM, NOW), true);
      const row = f.db.prepare("SELECT created_at, audio_expires_at, results_expires_at FROM meeting_jobs").get()!;
      assert.equal(row.created_at, NOW);
      assert.equal(row.audio_expires_at, NOW + (policy?.audio ?? 7) * 86400000);
      assert.equal(row.results_expires_at, NOW + (policy?.results ?? 90) * 86400000);
    } finally { f.db.close(); }
  }
});
test("deletion ledger suppresses outbox sends even before head and job cleanup", async () => {
  const f = fixture();
  try {
    const id = await claim(f); await f.repository.completeUpload(f.value, id, CHECKSUM, NOW);
    f.db.prepare("INSERT INTO deleted_meetings VALUES (?, ?, ?)").run("local-org", RUN, NOW);
    let sends = 0;
    const outbox = new D1ProcessingOutbox(f.binding, { async send() { sends++; } });
    await outbox.dispatch(RUN); await outbox.dispatchPending();
    assert.equal(sends, 0);
  } finally { f.db.close(); }
});
test("worker fetch keeps dispatcher private and rejects unconfigured and short admin secrets", async () => {
  const f = fixture();
  try {
    const env = { JOBS: f.binding, ARTIFACTS: { async get() { return null; }, async put() { return {}; } }, PROCESSING_QUEUE: { async send() { assert.fail("must not dispatch"); } } };
    assert.equal((await worker.fetch(new Request("https://local/health"), env)).status, 200);
    assert.equal((await worker.fetch(new Request("https://local/internal/dispatch", { method: "POST" }), env)).status, 404);
    for (const configuration of [{}, { INGEST_ADMIN_TOKEN: "short", INGEST_SIGNING_KEY: SIGNING, INGEST_ORGANIZATION_ID: "local-org" }, { INGEST_ADMIN_TOKEN: ADMIN, INGEST_SIGNING_KEY: ADMIN, INGEST_ORGANIZATION_ID: "local-org" }]) {
      const response = await worker.fetch(new Request("https://local/internal/capture-attempts", { method: "POST", headers: { Authorization: `Bearer ${ADMIN}` } }), { ...env, ...configuration });
      assert.equal(response.status, 503); assert.equal(f.count("capture_attempts"), 0);
    }
  } finally { f.db.close(); }
});
