import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import test from "node:test";
import { handleChunkIngestion } from "../src/chunk-ingestion.ts";
import type { ChunkCaptureAttempt, ChunkIngestionDependencies, ChunkReceipt } from "../src/chunk-ingestion.ts";
import type { AudioManifestV1 } from "../src/audio-manifest.ts";
import { CAPTURE_ATTEMPT_TTL_MS } from "../src/ingestion-contract.ts";

const ADMIN = "fixture-chunk-admin-secret-at-least-32-bytes";
const SIGNING = "fixture-chunk-signing-key-at-least-32-bytes";
const ORG = "fixture-org";
const RUN = "123e4567-e89b-42d3-a456-426614174000";
const OTHER_RUN = "123e4567-e89b-42d3-a456-426614174001";
const NOW = 1_800_000_000_000;
const TTL = 24 * 60 * 60 * 1000;
const MAX_BYTES = 20_971_520;
const MAX_SAMPLES = 172_800_000;
const REGISTER = "/internal/chunked-capture-attempts";
const BASE = `${REGISTER}/${RUN}`;
const hash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const encoded = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

function tokenFor(value: ChunkCaptureAttempt): string {
  return createHmac("sha256", SIGNING).update(JSON.stringify([
    "chunked-v1", value.organizationId, value.meetingId, value.generation, value.runId,
    value.expiresAt, MAX_BYTES, MAX_SAMPLES, 18,
  ])).digest("hex");
}
function attempt(runId = RUN, scheduled = false): ChunkCaptureAttempt {
  const value: ChunkCaptureAttempt = {
    runId, organizationId: scheduled ? "scheduled-org" : ORG,
    meetingId: scheduled ? "calendar-meeting" : runId, generation: scheduled ? 3 : 1,
    ...(scheduled ? { scheduleId: "fixture-schedule" } : {}),
    tokenHash: "", expiresAt: NOW + (scheduled ? 60_000 : TTL),
    maxChunkBytes: MAX_BYTES, maxTotalSamples: MAX_SAMPLES, maxChunks: 18,
    current: true, tombstoned: false,
  };
  value.tokenHash = hash(tokenFor(value));
  return value;
}
function prefix(value: ChunkCaptureAttempt): string {
  return `organizations/${value.organizationId}/meetings/${value.meetingId}/generations/${value.generation}/audio/`;
}
function wav(sampleCount = 2): Uint8Array {
  const bytes = new Uint8Array(44 + 2 * sampleCount);
  const view = new DataView(bytes.buffer);
  bytes.set(new TextEncoder().encode("RIFF")); view.setUint32(4, bytes.length - 8, true);
  bytes.set(new TextEncoder().encode("WAVEfmt "), 8); view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); view.setUint16(22, 1, true); view.setUint32(24, 16000, true);
  view.setUint32(28, 32000, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  bytes.set(new TextEncoder().encode("data"), 36); view.setUint32(40, bytes.length - 44, true);
  return bytes;
}
function receipt(bytes: Uint8Array, seq = 0, startSample = 0): ChunkReceipt {
  return { seq, startSample, sampleCount: (bytes.length - 44) / 2, wavBytes: bytes.length, sha256: hash(bytes) };
}
function manifest(chunks = [receipt(wav())], runId = RUN): AudioManifestV1 {
  return {
    version: 1, runId, format: { encoding: "pcm_s16le", sampleRate: 16000, channels: 1 },
    totalSamples: chunks.reduce((sum, chunk) => sum + chunk.sampleCount, 0), chunks: structuredClone(chunks),
  };
}
function request(path: string, method: string, token: string | null, body?: Uint8Array | string, extra = {}): Request {
  const headers = new Headers(extra);
  if (token !== null) headers.set("Authorization", `Bearer ${token}`);
  return new Request(`https://pipeline.example${path}`, { method, headers, body: body as BodyInit | undefined });
}
function registration(body: unknown = { runId: RUN }, token: string | null = ADMIN): Request {
  return request(REGISTER, "POST", token, JSON.stringify(body), { "Content-Type": "application/json" });
}
function upload(value = attempt(), bytes = wav(), seq: number | string = 0, start: number | string = 0, extra = {}): Request {
  return request(`${REGISTER}/${value.runId}/chunks/${seq}`, "PUT", tokenFor(value), bytes, {
    "Content-Type": "audio/wav", "X-Capture-Start-Sample": String(start), "X-Capture-SHA256": hash(bytes), ...extra,
  });
}
function complete(value = attempt(), body: unknown = manifest(), extra = {}): Request {
  return request(`${REGISTER}/${value.runId}/complete`, "POST", tokenFor(value), JSON.stringify(body), {
    "Content-Type": "application/json", ...extra,
  });
}
function revoke(value = attempt()): Request {
  return request(`${REGISTER}/${value.runId}`, "DELETE", tokenFor(value));
}
function forbidBodyReads(incoming: Request): Request {
  const fail = () => assert.fail("body must not be read before authentication and admission");
  Object.defineProperty(incoming, "body", { get: fail });
  for (const method of ["arrayBuffer", "bytes", "text", "json", "formData"] as const) {
    Object.defineProperty(incoming, method, { value: fail });
  }
  return incoming;
}
function fixture(seed = true, scheduled = false) {
  const records = new Map<string, ChunkCaptureAttempt>();
  if (seed) records.set(RUN, attempt(RUN, scheduled));
  const bindings = new Map<string, ReturnType<typeof identity>>();
  function identity() {
    const value = attempt(RUN, true);
    return {
      organizationId: value.organizationId, meetingId: value.meetingId, generation: value.generation,
      scheduleId: value.scheduleId!, expiresAt: value.expiresAt,
    };
  }
  if (scheduled) bindings.set(RUN, identity());
  const receipts = new Map<number, ChunkReceipt>();
  const pins = new Map<number, ChunkReceipt>();
  const claims = new Map<string, { kind: "chunk"; receipt: ChunkReceipt } | { kind: "manifest"; serialized: string }>();
  const objects = new Map<string, Uint8Array>();
  const finalized = new Map<string, AudioManifestV1>();
  const outbox = new Map<string, "pending" | "sent">();
  const calls = { register: 0, authorize: 0, claimChunk: 0, completeChunk: 0, claimManifest: 0, completeManifest: 0, release: 0, revoke: 0, put: 0, dispatch: 0, published: 0 };
  const state = { now: NOW, scheduledAllowed: true, storageFails: false, dispatchFails: false, manifestPin: "" };
  const live = (value: ChunkCaptureAttempt, now: number) => {
    const actual = records.get(value.runId);
    return !!actual && actual.current && !actual.tombstoned && actual.expiresAt > now
      && actual.organizationId === value.organizationId && actual.meetingId === value.meetingId
      && actual.generation === value.generation && actual.tokenHash === value.tokenHash
      && (!actual.scheduleId || state.scheduledAllowed);
  };
  const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);
  const deps: ChunkIngestionDependencies = {
    adminToken: ADMIN, signingKey: SIGNING, organizationId: ORG, now: () => state.now,
    repository: {
      async scheduledIdentity(runId) {
        return state.scheduledAllowed ? structuredClone(bindings.get(runId) ?? null) : null;
      },
      async register(value) {
        calls.register++;
        if (bindings.has(value.runId) && (!state.scheduledAllowed || !value.scheduleId || !same(bindings.get(value.runId), {
          organizationId: value.organizationId, meetingId: value.meetingId, generation: value.generation,
          scheduleId: value.scheduleId, expiresAt: value.expiresAt,
        }))) return null;
        const existing = records.get(value.runId);
        if (existing) return live(existing, state.now) || existing.expiresAt <= state.now && !existing.tombstoned && existing.current
          ? structuredClone(existing) : null;
        records.set(value.runId, structuredClone(value)); return structuredClone(value);
      },
      async authorize(runId, tokenHash) {
        calls.authorize++;
        const value = records.get(runId);
        return value?.tokenHash === tokenHash ? { ...structuredClone(value), current: value.current && (!value.scheduleId || state.scheduledAllowed) } : null;
      },
      async claimChunk(value, chunk, now) {
        calls.claimChunk++;
        if (!live(value, now)) return { status: "stale" };
        if (pins.has(chunk.seq) && !same(pins.get(chunk.seq), chunk)) return { status: "conflict" };
        if (receipts.has(chunk.seq)) return { status: same(receipts.get(chunk.seq), chunk) ? "duplicate" : "conflict" };
        if (state.manifestPin || claims.size) return { status: "busy" };
        pins.set(chunk.seq, structuredClone(chunk));
        const claimId = `chunk-${calls.claimChunk}`;
        claims.set(claimId, { kind: "chunk", receipt: structuredClone(chunk) });
        return { status: "acquired", claimId };
      },
      async completeChunk(value, claimId, chunk, now) {
        calls.completeChunk++;
        const claim = claims.get(claimId);
        if (!live(value, now) || claim?.kind !== "chunk" || !same(claim.receipt, chunk)) return false;
        assert.equal(hash(objects.get(`${prefix(value)}chunks/${chunk.seq}.wav`)!), chunk.sha256);
        receipts.set(chunk.seq, structuredClone(chunk)); return true;
      },
      async release(_value, claimId) { calls.release++; claims.delete(claimId); },
      async claimManifest(value, body, now) {
        calls.claimManifest++;
        if (!live(value, now)) return { status: "stale" };
        const serialized = JSON.stringify(body);
        if (state.manifestPin && state.manifestPin !== serialized) return { status: "conflict" };
        if (!same([...receipts.values()].sort((a, b) => a.seq - b.seq), body.chunks)) return { status: "conflict" };
        if (finalized.has(value.runId)) return { status: same(finalized.get(value.runId), body) ? "duplicate" : "conflict" };
        if (claims.size) return { status: "busy" };
        state.manifestPin = serialized;
        const claimId = `manifest-${calls.claimManifest}`;
        claims.set(claimId, { kind: "manifest", serialized }); return { status: "acquired", claimId };
      },
      async completeManifest(value, claimId, body, now) {
        calls.completeManifest++;
        const claim = claims.get(claimId);
        if (!live(value, now) || claim?.kind !== "manifest" || claim.serialized !== JSON.stringify(body)) return false;
        assert.deepEqual(JSON.parse(new TextDecoder().decode(objects.get(`${prefix(value)}manifest.json`)!)), body);
        finalized.set(value.runId, structuredClone(body)); outbox.set(value.runId, "pending"); return true;
      },
      async revoke(value, now) {
        calls.revoke++;
        if (!live(value, now)) return false;
        records.get(value.runId)!.tombstoned = true; return true;
      },
    },
    storage: {
      async put(key, object) {
        calls.put++;
        if (state.storageFails) throw new Error(`fixture-private-storage ${ADMIN}`);
        assert.equal(object.contentType, key.endsWith(".wav") ? "audio/wav" : "application/json");
        objects.set(key, Uint8Array.from(object.body));
      },
    },
    outbox: {
      async dispatch(runId) {
        calls.dispatch++;
        assert.ok(finalized.has(runId), "only a finalized manifest may reach dispatch");
        if (state.dispatchFails) throw new Error(`fixture-private-outbox ${SIGNING}`);
        if (outbox.get(runId) === "pending") { outbox.set(runId, "sent"); calls.published++; }
      },
    },
  };
  return { deps, records, bindings, receipts, pins, claims, objects, finalized, outbox, calls, state };
}
function unpublished(f: ReturnType<typeof fixture>): void {
  assert.equal(f.finalized.size, 0); assert.equal(f.outbox.size, 0);
  assert.equal(f.calls.dispatch, 0); assert.equal(f.calls.published, 0);
}
async function safeResponse(response: Response): Promise<void> {
  assert.equal(response.headers.get("Location"), null);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  const outward = `${await response.text()} ${JSON.stringify(Object.fromEntries(response.headers))}`;
  assert.ok(!outward.includes(ADMIN)); assert.ok(!outward.includes(SIGNING));
  assert.doesNotMatch(outward, /fixture-private-|Error:|organizations\//);
}
async function acceptChunks(f: ReturnType<typeof fixture>, chunks = [wav(), wav(3)], value = attempt()): Promise<AudioManifestV1> {
  const accepted: ChunkReceipt[] = [];
  let start = 0;
  for (const [seq, bytes] of chunks.entries()) {
    const response = await handleChunkIngestion(upload(value, bytes, seq, start), f.deps);
    assert.equal(response.status, 202, `chunk ${seq}`);
    accepted.push(receipt(bytes, seq, start)); start += (bytes.length - 44) / 2;
  }
  unpublished(f); return manifest(accepted, value.runId);
}

test("chunk registration issues a 24-hour domain-separated run-bound capability and never renews it", async () => {
  const f = fixture(false);
  const first = await handleChunkIngestion(registration(), f.deps);
  assert.equal(first.status, 201);
  const issued = await first.json();
  assert.deepEqual(issued, { runId: RUN, token: tokenFor(attempt()), uploadPath: BASE, expiresAt: NOW + TTL });
  assert.deepEqual(f.records.get(RUN), attempt());
  assert.ok(!JSON.stringify([...f.records.values()]).includes(issued.token));
  assert.equal(first.headers.get("Cache-Control"), "no-store");
  f.state.now += 1000;
  const retry = await handleChunkIngestion(registration(), f.deps);
  assert.equal(retry.status, 201); assert.deepEqual(await retry.json(), issued);
  assert.equal(f.calls.put, 0); unpublished(f);
  assert.equal(CAPTURE_ATTEMPT_TTL_MS, 15 * 60 * 1000, "legacy expiry is unchanged");
  const other = attempt(OTHER_RUN);
  assert.notEqual(tokenFor(other), issued.token);
  const legacy = createHmac("sha256", SIGNING).update(JSON.stringify([ORG, RUN, 1, NOW + TTL, MAX_BYTES])).digest("hex");
  assert.notEqual(legacy, issued.token);
});

test("registration authenticates and validates strong separate configuration before any body read", async () => {
  for (const token of [null, "wrong", `${ADMIN}-suffix`]) {
    const f = fixture(false);
    assert.equal((await handleChunkIngestion(forbidBodyReads(registration(undefined, token)), f.deps)).status, 401);
    assert.equal(f.calls.register, 0); assert.equal(f.calls.authorize, 0); assert.equal(f.calls.put, 0);
  }
  for (const [field, value] of [
    ["adminToken", undefined], ["adminToken", "x".repeat(31)], ["signingKey", undefined],
    ["signingKey", "x".repeat(31)], ["signingKey", ADMIN], ["organizationId", undefined], ["organizationId", "../tenant"],
  ] as const) {
    const f = fixture(false); f.deps[field] = value;
    assert.equal((await handleChunkIngestion(forbidBodyReads(registration()), f.deps)).status, 503, field);
    assert.equal(f.calls.register, 0); assert.equal(f.calls.put, 0);
  }
  for (const body of [
    {}, [], { runId: RUN.toUpperCase() }, { runId: "00000000-0000-0000-0000-000000000000" },
    ...["organizationId", "meetingId", "generation", "scheduleId", "expiresAt", "maxChunkBytes", "objectKey", "url"].map(
      field => ({ runId: RUN, [field]: "https://attacker.example/audio" }),
    ),
  ]) {
    const f = fixture(false);
    assert.equal((await handleChunkIngestion(registration(body), f.deps)).status, 400, JSON.stringify(body));
    assert.equal(f.calls.register, 0); assert.equal(f.calls.put, 0);
  }
  const f = fixture(false, true);
  const response = await handleChunkIngestion(registration(), f.deps);
  assert.equal(response.status, 201);
  assert.deepEqual(await response.json(), {
    runId: RUN, token: tokenFor(attempt(RUN, true)), uploadPath: BASE, expiresAt: attempt(RUN, true).expiresAt,
  });
  assert.deepEqual(f.records.get(RUN), attempt(RUN, true));
  const invalidated = fixture(false, true); invalidated.state.scheduledAllowed = false;
  assert.equal((await handleChunkIngestion(registration(), invalidated.deps)).status, 409);
  assert.equal(invalidated.records.size, 0); unpublished(invalidated);
});

test("exact routes, methods and bounded registration JSON reject before storage", async () => {
  for (const [path, method, status] of [
    [`${REGISTER}?url=https://attacker.example`, "POST", 400], [`${BASE}/chunks/0?objectKey=other`, "PUT", 400],
    [`${BASE}/complete?x=1`, "POST", 400], [REGISTER, "GET", 405], [BASE, "PUT", 405],
    [`${BASE}/chunks/0`, "POST", 405], [`${BASE}/complete`, "PUT", 405],
    [`${BASE}/chunks/0/extra`, "PUT", 404],
  ] as const) {
    const f = fixture();
    assert.equal((await handleChunkIngestion(forbidBodyReads(request(path, method, ADMIN)), f.deps)).status, status, `${method} ${path}`);
    assert.equal(f.calls.put, 0); unpublished(f);
  }
  for (const body of ["{", `{"runId":"${RUN}"}\n${" ".repeat(1024)}`]) {
    const f = fixture(false);
    const response = await handleChunkIngestion(request(REGISTER, "POST", ADMIN, body, { "Content-Type": "application/json" }), f.deps);
    assert.equal(response.status, body === "{" ? 400 : 413); assert.equal(f.calls.register, 0);
  }
});

test("chunk, complete and revoke require the run capability before bodies and reject admin or legacy tokens", async () => {
  const value = attempt();
  const legacy = createHmac("sha256", SIGNING).update(JSON.stringify([ORG, RUN, 1, value.expiresAt, MAX_BYTES])).digest("hex");
  for (const [path, method, body] of [
    [`${BASE}/chunks/0`, "PUT", wav()], [`${BASE}/complete`, "POST", JSON.stringify(manifest())], [BASE, "DELETE", undefined],
  ] as const) {
    for (const token of [null, "wrong", ADMIN, legacy, tokenFor(attempt(OTHER_RUN))]) {
      const f = fixture();
      const response = await handleChunkIngestion(forbidBodyReads(request(path, method, token, body)), f.deps);
      assert.equal(response.status, 401, `${method} ${path}`); await safeResponse(response);
      assert.equal(f.calls.claimChunk, 0); assert.equal(f.calls.claimManifest, 0); assert.equal(f.calls.revoke, 0);
      assert.equal(f.calls.put, 0); unpublished(f);
    }
  }
});

test("accepted chunks derive sample receipts and private keys without enqueue; same checksum never overwrites", async () => {
  const f = fixture(); const bytes = wav(3);
  const first = await handleChunkIngestion(upload(attempt(), bytes), f.deps);
  assert.equal(first.status, 202); await safeResponse(first);
  assert.deepEqual(f.receipts.get(0), receipt(bytes));
  assert.deepEqual([...f.objects.keys()], [`${prefix(attempt())}chunks/0.wav`]);
  assert.deepEqual(f.objects.get(`${prefix(attempt())}chunks/0.wav`), bytes); unpublished(f);
  assert.equal((await handleChunkIngestion(upload(attempt(), bytes), f.deps)).status, 202);
  const different = wav(3); different[44] = 1;
  for (const incoming of [upload(attempt(), different), upload(attempt(), bytes, 0, 1)]) {
    assert.equal((await handleChunkIngestion(incoming, f.deps)).status, 409);
  }
  assert.equal(f.calls.put, 1); assert.equal(f.calls.completeChunk, 1); assert.equal(f.claims.size, 0); unpublished(f);
});

test("canonical sequence, start sample, checksum and three-hour end bounds are checked before R2", async () => {
  for (const seq of ["00", "01", "-1", "18", "1.0", "1e0", "%30", "9007199254740992"]) {
    const f = fixture();
    assert.equal((await handleChunkIngestion(forbidBodyReads(upload(attempt(), wav(), seq)), f.deps)).status, 400, seq);
    assert.equal(f.calls.put, 0);
  }
  for (const start of ["-1", "00", "+1", "1.0", "1e3", "9007199254740992"]) {
    const f = fixture();
    assert.equal((await handleChunkIngestion(forbidBodyReads(upload(attempt(), wav(), 0, start)), f.deps)).status, 400, start);
    assert.equal(f.calls.put, 0);
  }
  for (const checksum of ["", "A".repeat(64), "g".repeat(64), "a".repeat(63), "a".repeat(65)]) {
    const f = fixture();
    assert.equal((await handleChunkIngestion(forbidBodyReads(upload(attempt(), wav(), 0, 0, { "X-Capture-SHA256": checksum })), f.deps)).status, 400);
    assert.equal(f.calls.put, 0);
  }
  for (const header of ["X-Capture-Start-Sample", "X-Capture-SHA256"]) {
    const f = fixture(); const incoming = upload(); incoming.headers.delete(header);
    assert.equal((await handleChunkIngestion(forbidBodyReads(incoming), f.deps)).status, 400);
    assert.equal(f.calls.put, 0);
  }
  const wrong = fixture();
  assert.equal((await handleChunkIngestion(upload(attempt(), wav(), 0, 0, { "X-Capture-SHA256": "a".repeat(64) }), wrong.deps)).status, 400);
  assert.equal(wrong.calls.claimChunk, 0); assert.equal(wrong.calls.put, 0);
  const overflow = fixture();
  assert.equal((await handleChunkIngestion(upload(attempt(), wav(), 17, MAX_SAMPLES - 1), overflow.deps)).status, 400);
  assert.equal(overflow.calls.put, 0);
  const boundary = fixture();
  assert.equal((await handleChunkIngestion(upload(attempt(), wav(), 17, MAX_SAMPLES - 2), boundary.deps)).status, 202);
  assert.deepEqual(boundary.receipts.get(17), receipt(wav(), 17, MAX_SAMPLES - 2)); unpublished(boundary);
});

test("fixed PCM WAV structure and declared and actual 20MiB bounds reject before claims", async () => {
  for (const offset of [0, 4, 8, 12, 16, 20, 22, 24, 28, 32, 34, 36, 40]) {
    const f = fixture(); const bytes = wav(); bytes[offset] ^= 1;
    assert.equal((await handleChunkIngestion(upload(attempt(), bytes), f.deps)).status, 400, `header offset ${offset}`);
    assert.equal(f.calls.claimChunk, 0); assert.equal(f.calls.put, 0);
  }
  for (const bytes of [new Uint8Array(), new Uint8Array(43), wav(0), wav().slice(0, 47)]) {
    const f = fixture();
    assert.equal((await handleChunkIngestion(upload(attempt(), bytes), f.deps)).status, 400);
    assert.equal(f.calls.put, 0);
  }
  const declared = fixture();
  assert.equal((await handleChunkIngestion(forbidBodyReads(upload(attempt(), wav(), 0, 0, { "Content-Length": String(MAX_BYTES + 1) })), declared.deps)).status, 413);
  for (const length of ["47", "49", "-1", "1e2", "048"]) {
    const f = fixture();
    assert.equal((await handleChunkIngestion(upload(attempt(), wav(), 0, 0, { "Content-Length": length }), f.deps)).status, 400, length);
    assert.equal(f.calls.put, 0);
  }
  const actual = fixture(); const oversized = wav((MAX_BYTES - 44) / 2 + 1);
  assert.equal((await handleChunkIngestion(upload(attempt(), oversized, 0, 0, { "Content-Length": "48" }), actual.deps)).status, 413);
  assert.equal(actual.calls.put, 0);
  const f = fixture(); const bytes = wav((MAX_BYTES - 44) / 2);
  assert.equal((await handleChunkIngestion(upload(attempt(), bytes, 0, 0, { "Content-Length": String(MAX_BYTES) }), f.deps)).status, 202);
  assert.equal(f.receipts.get(0)?.wavBytes, MAX_BYTES); unpublished(f);
  for (const incoming of [upload(attempt(), wav(), 0, 0, { "Content-Type": "application/octet-stream" }), complete(attempt(), manifest(), { "Content-Type": "text/plain" })]) {
    const media = fixture();
    assert.equal((await handleChunkIngestion(forbidBodyReads(incoming), media.deps)).status, 415);
    assert.equal(media.calls.put, 0);
  }
});

test("completion writes one canonical immutable manifest only after all receipts and retries dispatch without rewriting", async () => {
  const f = fixture(); const body = await acceptChunks(f);
  const first = await handleChunkIngestion(complete(attempt(), body), f.deps);
  assert.equal(first.status, 202); await safeResponse(first);
  assert.deepEqual(f.objects.get(`${prefix(attempt())}manifest.json`), encoded(body));
  assert.deepEqual(f.finalized.get(RUN), body); assert.equal(f.outbox.get(RUN), "sent");
  assert.equal(f.calls.published, 1); assert.equal(f.calls.put, 3); assert.equal(f.claims.size, 0);
  const reordered = { chunks: body.chunks, totalSamples: body.totalSamples, format: { channels: 1, sampleRate: 16000, encoding: "pcm_s16le" }, runId: RUN, version: 1 };
  assert.equal((await handleChunkIngestion(complete(attempt(), reordered), f.deps)).status, 202);
  assert.equal(f.calls.put, 3); assert.equal(f.calls.completeManifest, 1); assert.equal(f.calls.published, 1);
  const shortened = manifest([body.chunks[0]]);
  assert.equal((await handleChunkIngestion(complete(attempt(), shortened), f.deps)).status, 409);
  assert.deepEqual(f.objects.get(`${prefix(attempt())}manifest.json`), encoded(body));
  assert.equal(f.calls.put, 3); assert.equal(f.calls.published, 1);
});

test("completion rejects missing, extra or mismatched persisted receipts without writing manifest or dispatching", async () => {
  for (const kind of ["missing", "extra", "checksum", "start", "samples"] as const) {
    const f = fixture(); const body = await acceptChunks(f);
    if (kind === "missing") f.receipts.delete(1);
    if (kind === "extra") f.receipts.set(2, receipt(wav(), 2, body.totalSamples));
    if (kind === "checksum") f.receipts.get(1)!.sha256 = "a".repeat(64);
    if (kind === "start") f.receipts.get(1)!.startSample++;
    if (kind === "samples") f.receipts.get(1)!.sampleCount++;
    assert.equal((await handleChunkIngestion(complete(attempt(), body), f.deps)).status, 409, kind);
    assert.equal(f.calls.put, 2); assert.equal(f.calls.completeManifest, 0); unpublished(f);
  }
});

test("completion enforces exact AudioManifestV1, matching run and the raw 64KiB body limit", async () => {
  const valid = manifest();
  for (const body of [
    { ...valid, runId: OTHER_RUN }, { ...valid, url: "https://attacker.example/manifest.json" },
    { ...valid, format: { ...valid.format, objectKey: "other" } },
    { ...valid, chunks: [{ ...valid.chunks[0], objectKey: "other" }] },
    { ...valid, chunks: [{ ...valid.chunks[0], seq: 1 }] },
    { ...valid, chunks: [{ ...valid.chunks[0], startSample: 1 }] },
    { ...valid, totalSamples: valid.totalSamples + 1 }, { ...valid, chunks: [] },
  ]) {
    const f = fixture();
    assert.equal((await handleChunkIngestion(complete(attempt(), body), f.deps)).status, 400);
    assert.equal(f.calls.claimManifest, 0); assert.equal(f.calls.put, 0); unpublished(f);
  }
  const exact = fixture(); await acceptChunks(exact, [wav()]);
  const serialized = JSON.stringify(valid); const atLimit = serialized + " ".repeat(65_536 - encoded(valid).length);
  const response = await handleChunkIngestion(request(`${BASE}/complete`, "POST", tokenFor(attempt()), atLimit, { "Content-Type": "application/json" }), exact.deps);
  assert.equal(response.status, 202); assert.deepEqual(exact.objects.get(`${prefix(attempt())}manifest.json`), encoded(valid));
  const actual = fixture();
  assert.equal((await handleChunkIngestion(request(`${BASE}/complete`, "POST", tokenFor(attempt()), atLimit + " ", { "Content-Type": "application/json" }), actual.deps)).status, 413);
  assert.equal(actual.calls.claimManifest, 0); assert.equal(actual.calls.put, 0); unpublished(actual);
  const declared = fixture();
  assert.equal((await handleChunkIngestion(forbidBodyReads(complete(attempt(), valid, { "Content-Length": "65537" })), declared.deps)).status, 413);
  assert.equal(declared.calls.put, 0);
});

test("expiry, tombstone, generation and scheduled fences reject before body and registration cannot resurrect", async () => {
  for (const kind of ["expired", "tombstoned", "superseded", "wrong-org", "wrong-meeting", "wrong-generation", "wrong-limit", "scheduled"] as const) {
    const f = fixture(true, kind === "scheduled"); const value = attempt(RUN, kind === "scheduled"); const record = f.records.get(RUN)!;
    if (kind === "expired") f.state.now = record.expiresAt;
    if (kind === "tombstoned") record.tombstoned = true;
    if (kind === "superseded") record.current = false;
    if (kind === "wrong-org") record.organizationId = "other-org";
    if (kind === "wrong-meeting") record.meetingId = OTHER_RUN;
    if (kind === "wrong-generation") record.generation = 2;
    if (kind === "wrong-limit") record.maxChunks = 19;
    if (kind === "scheduled") f.state.scheduledAllowed = false;
    for (const incoming of [upload(value), complete(value)]) {
      assert.equal((await handleChunkIngestion(forbidBodyReads(incoming), f.deps)).status, kind === "expired" ? 410 : 409, kind);
    }
    if (["expired", "tombstoned", "superseded", "scheduled"].includes(kind)) {
      assert.equal((await handleChunkIngestion(registration(), f.deps)).status, kind === "expired" ? 410 : 409);
    }
    assert.equal(f.calls.put, 0); unpublished(f);
  }
});

test("invalidation during awaited chunk or manifest storage prevents receipt acceptance and publication", async () => {
  for (const stage of ["chunk", "manifest"] as const) {
    for (const kind of ["expired", "tombstoned", "superseded", "scheduled"] as const) {
      const scheduled = kind === "scheduled"; const f = fixture(true, scheduled); const value = attempt(RUN, scheduled);
      const body = stage === "manifest" ? await acceptChunks(f, [wav()], value) : undefined;
      const put = f.deps.storage.put;
      f.deps.storage.put = async (key, object) => {
        await put(key, object);
        if (kind === "expired") f.state.now = value.expiresAt;
        if (kind === "tombstoned") f.records.get(RUN)!.tombstoned = true;
        if (kind === "superseded") f.records.get(RUN)!.current = false;
        if (kind === "scheduled") f.state.scheduledAllowed = false;
      };
      const response = await handleChunkIngestion(stage === "chunk" ? upload(value) : complete(value, body), f.deps);
      assert.equal(response.status, kind === "expired" ? 410 : 409, `${stage}:${kind}`);
      if (stage === "chunk") assert.equal(f.receipts.size, 0);
      assert.equal(f.claims.size, 0); unpublished(f);
    }
  }
});

test("storage failure releases the lease but pins immutable content for same-request retry", async () => {
  for (const stage of ["chunk", "manifest"] as const) {
    const f = fixture(); const body = stage === "manifest" ? await acceptChunks(f, [wav()]) : undefined;
    f.state.storageFails = true;
    const response = await handleChunkIngestion(stage === "chunk" ? upload() : complete(attempt(), body), f.deps);
    assert.equal(response.status, 503); await safeResponse(response);
    assert.equal(f.claims.size, 0); unpublished(f);
    f.state.storageFails = false;
    const different = wav(); different[44] = 1;
    const conflicting = stage === "chunk" ? upload(attempt(), different) : complete(attempt(), manifest([receipt(different)]));
    const puts = f.calls.put;
    assert.equal((await handleChunkIngestion(conflicting, f.deps)).status, 409);
    assert.equal(f.calls.put, puts);
    assert.equal((await handleChunkIngestion(stage === "chunk" ? upload() : complete(attempt(), body), f.deps)).status, 202);
    assert.equal(f.claims.size, 0);
    if (stage === "chunk") unpublished(f); else assert.equal(f.calls.published, 1);
  }
  const f = fixture(); const body = await acceptChunks(f, [wav()]); f.state.dispatchFails = true;
  const failed = await handleChunkIngestion(complete(attempt(), body), f.deps);
  assert.equal(failed.status, 503); await safeResponse(failed);
  assert.deepEqual(f.finalized.get(RUN), body); assert.equal(f.outbox.get(RUN), "pending");
  f.state.dispatchFails = false;
  assert.equal((await handleChunkIngestion(complete(attempt(), body), f.deps)).status, 202);
  assert.equal(f.calls.put, 2); assert.equal(f.calls.completeManifest, 1); assert.equal(f.calls.published, 1);
});

test("aborted body cannot claim or enqueue and a fresh upload remains retryable", async () => {
  const f = fixture(); const incoming = upload();
  Object.defineProperty(incoming, "body", { value: new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(wav().slice(0, 20)); controller.error(new Error("fixture-private-aborted-body")); },
  }) });
  const response = await handleChunkIngestion(incoming, f.deps);
  assert.equal(response.status, 503); await safeResponse(response);
  assert.equal(f.calls.claimChunk, 0); assert.equal(f.calls.put, 0); unpublished(f);
  assert.equal((await handleChunkIngestion(upload(), f.deps)).status, 202); unpublished(f);
});

test("exclusive claims reject overlapping writes and completion while a chunk is still in flight", async () => {
  const f = fixture(); const put = f.deps.storage.put;
  let entered!: () => void; const started = new Promise<void>(resolve => { entered = resolve; });
  let finish!: () => void; const gate = new Promise<void>(resolve => { finish = resolve; });
  f.deps.storage.put = async (key, object) => { entered(); await gate; await put(key, object); };
  const first = handleChunkIngestion(upload(), f.deps);
  try {
    await Promise.race([started, first.then(() => assert.fail("first upload did not reach storage"))]);
    const different = wav(); different[44] = 1;
    assert.equal((await handleChunkIngestion(upload(attempt(), different), f.deps)).status, 409);
    assert.equal((await handleChunkIngestion(complete(), f.deps)).status, 409); unpublished(f);
  } finally { finish(); }
  assert.equal((await first).status, 202); assert.equal(f.calls.put, 1); assert.equal(f.claims.size, 0); unpublished(f);
});

test("capability revoke tombstones immediately and fences in-flight chunk and manifest storage", async () => {
  for (const stage of ["idle", "chunk", "manifest"] as const) {
    const f = fixture(); const body = stage === "manifest" ? await acceptChunks(f, [wav()]) : undefined;
    let pending: Promise<Response> | undefined;
    let finish!: () => void;
    if (stage !== "idle") {
      const put = f.deps.storage.put;
      let entered!: () => void; const started = new Promise<void>(resolve => { entered = resolve; });
      const gate = new Promise<void>(resolve => { finish = resolve; });
      f.deps.storage.put = async (key, object) => { entered(); await gate; await put(key, object); };
      pending = handleChunkIngestion(stage === "chunk" ? upload() : complete(attempt(), body), f.deps);
      await Promise.race([started, pending.then(() => assert.fail("request did not reach storage"))]);
    }
    try {
      assert.equal((await handleChunkIngestion(forbidBodyReads(revoke()), f.deps)).status, 204);
      assert.equal(f.records.get(RUN)!.tombstoned, true);
      if (pending) assert.equal(f.claims.size, 1, "revocation preserves the active lease for deletion wait");
      const puts = f.calls.put;
      for (const incoming of [upload(), complete()]) {
        assert.equal((await handleChunkIngestion(forbidBodyReads(incoming), f.deps)).status, 409);
      }
      assert.equal((await handleChunkIngestion(registration(), f.deps)).status, 409);
      assert.equal(f.calls.put, puts); unpublished(f);
    } finally { if (pending) finish(); }
    if (pending) assert.equal((await pending).status, 409);
    if (stage === "chunk") assert.equal(f.receipts.size, 0);
    assert.equal(f.claims.size, 0); unpublished(f);
  }
});
