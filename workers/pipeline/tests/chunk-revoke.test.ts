import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { SQLInputValue } from "node:sqlite";
import test from "node:test";
import type { TestContext } from "node:test";
import { handleChunkIngestion } from "../src/chunk-ingestion.ts";
import type { ChunkIngestionDependencies, ChunkReceipt } from "../src/chunk-ingestion.ts";
import { D1ChunkIngestionRepository } from "../src/chunk-repository.ts";
import { D1IngestionRepository } from "../src/ingestion-repository.ts";
import type { IngestionD1Binding, IngestionD1Statement } from "../src/ingestion-repository.ts";
import { D1ProcessingOutbox } from "../src/outbox.ts";
import { R2PrivateStorage } from "../src/storage.ts";
import type { MeetingJob } from "../src/contracts.ts";

const ADMIN = "fixture-revoke-admin-secret-at-least-32-bytes";
const SIGNING = "fixture-revoke-signing-key-at-least-32-bytes";
const ORG = "fixture-org";
const RUN = "123e4567-e89b-42d3-a456-426614174000";
const BASE = "/internal/chunked-capture-attempts";
const NOW = 1_800_000_000_000;
const TTL = 24 * 60 * 60 * 1000;
const hash = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");
interface Capability { runId: string; token: string; uploadPath: string; expiresAt: number }

function wav(): Uint8Array {
  const bytes = new Uint8Array(48);
  const view = new DataView(bytes.buffer);
  bytes.set(new TextEncoder().encode("RIFF")); view.setUint32(4, 40, true);
  bytes.set(new TextEncoder().encode("WAVEfmt "), 8); view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); view.setUint16(22, 1, true); view.setUint32(24, 16000, true);
  view.setUint32(28, 32000, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  bytes.set(new TextEncoder().encode("data"), 36); view.setUint32(40, 4, true);
  return bytes;
}
function receipt(seq = 0): ChunkReceipt {
  return { seq, startSample: seq * 2, sampleCount: 2, wavBytes: 48, sha256: hash(wav()) };
}
function manifest() {
  return { version: 1, runId: RUN, format: { encoding: "pcm_s16le", sampleRate: 16000, channels: 1 },
    totalSamples: 2, chunks: [receipt()] };
}
function request(path: string, method: string, token: string, body?: string | Uint8Array, headers = {}): Request {
  return new Request(`https://pipeline.example${path}`, { method,
    headers: { Authorization: `Bearer ${token}`, ...headers }, body: body as BodyInit | undefined });
}
function registration(): Request {
  return request(BASE, "POST", ADMIN, JSON.stringify({ runId: RUN }), { "Content-Type": "application/json" });
}
function upload(cap: Capability, token = cap.token): Request {
  return request(`${cap.uploadPath}/chunks/0`, "PUT", token, wav(), {
    "Content-Type": "audio/wav", "X-Capture-Start-Sample": "0", "X-Capture-SHA256": hash(wav()),
  });
}
function complete(cap: Capability, token = cap.token): Request {
  return request(`${cap.uploadPath}/complete`, "POST", token, JSON.stringify(manifest()), { "Content-Type": "application/json" });
}
function unread(incoming: Request) {
  let reads = 0;
  const fail = () => { reads++; throw new Error("request body must remain unread"); };
  Object.defineProperty(incoming, "body", { get: fail });
  for (const method of ["arrayBuffer", "bytes", "text", "json", "formData"]) {
    Object.defineProperty(incoming, method, { value: fail });
  }
  return { incoming, reads: () => reads };
}

function fixture(t: TestContext) {
  const state = { now: NOW, puts: 0, dispatches: 0 };
  t.mock.method(Date, "now", () => state.now);
  const db = new DatabaseSync(":memory:");
  const directory = new URL("../migrations/", import.meta.url);
  for (const name of readdirSync(directory).filter(name => name.endsWith(".sql")).sort()) {
    db.exec(readFileSync(new URL(name, directory), "utf8"));
  }
  db.exec("PRAGMA foreign_keys = ON");
  db.prepare("INSERT INTO organizations (id,name) VALUES (?, 'Fixture')").run(ORG);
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
      db.exec("BEGIN IMMEDIATE");
      try {
        const results = batch.map(statement => statements.get(statement)!());
        db.exec("COMMIT"); return results;
      } catch (error) { db.exec("ROLLBACK"); throw error; }
    },
  };
  let claims = 0;
  const repository = new D1ChunkIngestionRepository(binding, () => `claim-${++claims}`);
  const legacy = new D1IngestionRepository(binding);
  const objects = new Map<string, { bytes: Uint8Array; contentType: string }>();
  const queue: MeetingJob[] = [];
  const outbox = new D1ProcessingOutbox(binding, { async send(job) { queue.push(structuredClone(job)); } }, () => state.now);
  const deps: ChunkIngestionDependencies = {
    adminToken: ADMIN, signingKey: SIGNING, organizationId: ORG, repository, now: () => state.now,
    storage: new R2PrivateStorage({
      async put(key, bytes, options) {
        state.puts++;
        assert.deepEqual(options.onlyIf, { etagDoesNotMatch: "*" });
        if (objects.has(key)) return null;
        objects.set(key, { bytes: Uint8Array.from(bytes), contentType: options.httpMetadata.contentType });
        return { key };
      },
      async get(key) {
        const object = objects.get(key);
        return object ? { size: object.bytes.byteLength, httpMetadata: { contentType: object.contentType },
          async arrayBuffer() { return Uint8Array.from(object.bytes).buffer; } } : null;
      },
    }),
    outbox: { async dispatch(runId) { state.dispatches++; await outbox.dispatch(runId); } },
  };
  const parent = () => db.prepare("SELECT * FROM capture_attempts WHERE run_id = ?").get(RUN)!;
  const snapshot = () => ({
    attempts: db.prepare("SELECT * FROM capture_attempts ORDER BY run_id").all(),
    chunks: db.prepare("SELECT * FROM capture_chunks ORDER BY run_id,seq").all(),
    heads: db.prepare("SELECT * FROM meeting_heads ORDER BY organization_id,meeting_id").all(),
    jobs: db.prepare("SELECT * FROM meeting_jobs ORDER BY organization_id,meeting_id,generation").all(),
    outbox: db.prepare("SELECT * FROM processing_outbox ORDER BY run_id").all(),
    objects: structuredClone([...objects]), queue: structuredClone(queue), puts: state.puts, dispatches: state.dispatches,
  });
  return { db, deps, repository, legacy, state, parent, snapshot };
}
type Fixture = ReturnType<typeof fixture>;
async function register(f: Fixture): Promise<Capability> {
  const response = await handleChunkIngestion(registration(), f.deps);
  assert.equal(response.status, 201, "administrator can register a chunked capture attempt");
  const cap = await response.json() as Capability;
  assert.equal(cap.expiresAt, NOW + TTL);
  assert.equal(cap.uploadPath, `${BASE}/${RUN}`);
  assert.equal(f.parent().token_hash, hash(cap.token));
  return cap;
}
async function rejectsWithoutBody(f: Fixture, incoming: Request, statuses: number[]) {
  const guarded = unread(incoming);
  const response = await handleChunkIngestion(guarded.incoming, f.deps);
  assert.ok(statuses.includes(response.status), `expected ${statuses.join(" or ")}, received ${response.status}`);
  assert.equal(guarded.reads(), 0);
}
async function wrongCapabilities(f: Fixture, cap: Capability) {
  const before = f.snapshot();
  const changed = `${cap.token[0] === "0" ? "1" : "0"}${cap.token.slice(1)}`;
  for (const token of [changed, "f".repeat(64), ADMIN]) {
    for (const incoming of [request(cap.uploadPath, "DELETE", token), upload(cap, token), complete(cap, token)]) {
      await rejectsWithoutBody(f, incoming, [401]);
    }
  }
  assert.deepEqual(f.snapshot(), before, "wrong capabilities cannot mutate storage, admission or dispatch");
}

test("unexpired DELETE replay acknowledges the same retired chunk run without renewing or publishing it", async t => {
  for (const activeClaim of [false, true]) {
    await t.test(activeClaim ? "accepted chunk with an in-flight next-chunk lease" : "before the first chunk", async t => {
      const f = fixture(t);
      try {
        const cap = await register(f);
        await wrongCapabilities(f, cap);
        const value = await f.repository.authorize(RUN, hash(cap.token));
        assert.ok(value);
        let claimId: string | undefined;
        if (activeClaim) {
          assert.equal((await handleChunkIngestion(upload(cap), f.deps)).status, 202);
          const claim = await f.repository.claimChunk(value, receipt(1), f.state.now);
          assert.equal(claim.status, "acquired");
          if (claim.status !== "acquired") throw new Error("expected active chunk claim");
          claimId = claim.claimId;
          assert.equal(f.parent().claim_id, claimId);
          assert.equal(f.parent().claim_until, NOW + 60_000);
        }
        const before = f.parent();
        const first = await handleChunkIngestion(request(cap.uploadPath, "DELETE", cap.token), f.deps);
        assert.equal(first.status, 204);
        assert.equal(first.headers.get("Cache-Control"), "no-store");
        assert.equal(await first.text(), "");
        assert.deepEqual({ ...f.parent() }, { ...before, current: 0, tombstoned: 1 }, "revocation only retires the attempt and preserves identity and any active lease");
        const retired = f.snapshot();
        f.state.now += 1000;
        const replay = await handleChunkIngestion(request(cap.uploadPath, "DELETE", cap.token), f.deps);
        assert.deepEqual(f.snapshot(), retired, "DELETE replay cannot renew expiry, clear a lease or publish work");
        await wrongCapabilities(f, cap);
        await rejectsWithoutBody(f, upload(cap), [401, 409]);
        await rejectsWithoutBody(f, complete(cap), [401, 409]);
        assert.equal((await handleChunkIngestion(registration(), f.deps)).status, 409);
        assert.equal(await f.legacy.register({ runId: RUN, organizationId: ORG, meetingId: RUN, generation: 1,
          tokenHash: hash(cap.token), expiresAt: f.state.now + TTL, maxBytes: 20_971_520, current: true, tombstoned: false }), null,
          "a retired chunk run cannot fall back to legacy registration");
        if (claimId) assert.equal(await f.repository.completeChunk(value, claimId, receipt(1), f.state.now), false);
        assert.deepEqual(f.snapshot(), retired, "revoked writes and registration retries leave the retired run and all artifacts unchanged");
        assert.equal(retired.jobs.length, 0); assert.equal(retired.heads.length, 0); assert.equal(retired.outbox.length, 0);
        assert.equal(retired.queue.length, 0); assert.equal(retired.dispatches, 0);
        assert.equal(replay.status, 204, "replaying DELETE with the same unexpired capability must acknowledge revocation");
        assert.equal(replay.headers.get("Cache-Control"), "no-store");
        assert.equal(await replay.text(), "");
      } finally { f.db.close(); }
    });
  }
});

test("DELETE stays fail-closed after capability expiry and cannot revoke an accepted manifest", async t => {
  for (const revoked of [false, true]) {
    await t.test(revoked ? "expired revoked capability" : "expired live capability", async t => {
      const f = fixture(t);
      try {
        const cap = await register(f);
        if (revoked) assert.equal((await handleChunkIngestion(request(cap.uploadPath, "DELETE", cap.token), f.deps)).status, 204);
        const before = f.snapshot();
        f.state.now = cap.expiresAt;
        await rejectsWithoutBody(f, request(cap.uploadPath, "DELETE", cap.token), [401, 410]);
        await wrongCapabilities(f, cap);
        assert.equal((await handleChunkIngestion(registration(), f.deps)).status, 409);
        assert.deepEqual(f.snapshot(), before, "expired capabilities cannot become valid again or extend persisted expiry");
      } finally { f.db.close(); }
    });
  }
  await t.test("accepted manifest retains its job, immutable audio and dispatched outbox", async t => {
    const f = fixture(t);
    try {
      const cap = await register(f);
      assert.equal((await handleChunkIngestion(upload(cap), f.deps)).status, 202);
      assert.equal((await handleChunkIngestion(complete(cap), f.deps)).status, 202);
      assert.equal(f.parent().accepted, 1);
      const accepted = f.snapshot();
      assert.equal(accepted.jobs.length, 1); assert.equal(accepted.heads.length, 1); assert.equal(accepted.outbox.length, 1);
      assert.equal(accepted.objects.length, 2); assert.equal(accepted.puts, 2);
      assert.deepEqual(accepted.queue, [{ organizationId: ORG, meetingId: RUN, generation: 1 }]);
      assert.equal(accepted.outbox[0].sent_at, NOW);
      await wrongCapabilities(f, cap);
      for (let retry = 0; retry < 2; retry++) {
        await rejectsWithoutBody(f, request(cap.uploadPath, "DELETE", cap.token), [409]);
      }
      assert.deepEqual(f.snapshot(), accepted, "DELETE cannot turn completed capture into a tombstone or erase or redispatch its results");
    } finally { f.db.close(); }
  });
});
