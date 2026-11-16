import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import test from "node:test";
import { CAPTURE_ATTEMPT_TTL_MS, MAX_CAPTURE_AUDIO_BYTES, handleIngestion } from "../src/ingestion-contract.ts";
import type { CaptureAttempt, IngestionDependencies } from "../src/ingestion-contract.ts";

const ADMIN = "fixture-admin-secret-at-least-32-bytes";
const SIGNING_KEY = "fixture-signing-key-at-least-32-bytes";
const ORG = "fixture-org";
const RUN = "123e4567-e89b-42d3-a456-426614174000";
const OTHER_RUN = "123e4567-e89b-42d3-a456-426614174001";
const NOW = 1_800_000_000_000;
const REGISTER = "/internal/capture-attempts";
const UPLOAD = `${REGISTER}/${RUN}/audio`;
const hash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
function tokenFor(attempt: CaptureAttempt) {
  return createHmac("sha256", SIGNING_KEY).update(JSON.stringify([
    attempt.organizationId, attempt.runId, 1, attempt.expiresAt, attempt.maxBytes,
  ])).digest("hex");
}
function attempt(runId = RUN): CaptureAttempt {
  const value: CaptureAttempt = {
    runId, organizationId: ORG, meetingId: runId, generation: 1,
    tokenHash: "", expiresAt: NOW + CAPTURE_ATTEMPT_TTL_MS,
    maxBytes: MAX_CAPTURE_AUDIO_BYTES, current: true, tombstoned: false,
  };
  value.tokenHash = hash(tokenFor(value));
  return value;
}
function audioKey(value: CaptureAttempt) {
  return `organizations/${value.organizationId}/meetings/${value.meetingId}/generations/${value.generation}/audio`;
}
function wav(length = 48) {
  const bytes = new Uint8Array(length);
  const view = new DataView(bytes.buffer);
  bytes.set(new TextEncoder().encode("RIFF"), 0); view.setUint32(4, length - 8, true);
  bytes.set(new TextEncoder().encode("WAVEfmt "), 8); view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); view.setUint16(22, 1, true); view.setUint32(24, 16000, true);
  view.setUint32(28, 32000, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  bytes.set(new TextEncoder().encode("data"), 36); view.setUint32(40, length - 44, true);
  return bytes;
}
function request(path: string, method: string, authorization: string | null, body?: Uint8Array | string, extra = {}) {
  const headers = new Headers(extra);
  if (authorization !== null) headers.set("Authorization", authorization);
  return new Request(`https://pipeline.example${path}`, { method, headers, body: body as BodyInit | undefined });
}
function registration(body: unknown = { runId: RUN }, authorization: string | null = `Bearer ${ADMIN}`) {
  return request(REGISTER, "POST", authorization, JSON.stringify(body), { "Content-Type": "application/json" });
}
function upload(value: CaptureAttempt, bytes = wav(), path = `${REGISTER}/${value.runId}/audio`, extra = {}) {
  return request(path, "PUT", `Bearer ${tokenFor(value)}`, bytes, { "Content-Type": "audio/wav", ...extra });
}
function forbidBodyReads(incoming: Request) {
  const fail = () => assert.fail("body must not be read before authorization and admission checks");
  Object.defineProperty(incoming, "body", { get: fail });
  for (const method of ["arrayBuffer", "bytes", "text", "json", "formData"] as const) {
    Object.defineProperty(incoming, method, { value: fail });
  }
  return incoming;
}
function fixture(seed = true) {
  const records = new Map<string, CaptureAttempt>();
  if (seed) records.set(RUN, attempt());
  const checksums = new Map<string, string>();
  const claims = new Map<string, { id: string; checksum: string }>();
  const objects = new Map<string, Uint8Array>();
  const jobs = new Map<string, { organizationId: string; meetingId: string; generation: number }>();
  const heads = new Map<string, number>();
  const outbox = new Map<string, "pending" | "sent">();
  const calls = { register: 0, authorize: 0, claim: 0, complete: 0, put: 0, dispatch: 0, published: 0 };
  const state = { now: NOW, storageFails: false, dispatchFails: false };
  const live = (value: CaptureAttempt, now: number) => {
    const actual = records.get(value.runId);
    return actual !== undefined && actual.current && !actual.tombstoned && actual.expiresAt > now
      && actual.organizationId === value.organizationId && actual.meetingId === value.meetingId
      && actual.generation === value.generation && actual.tokenHash === value.tokenHash;
  };
  const deps: IngestionDependencies = {
    adminToken: ADMIN, signingKey: SIGNING_KEY, organizationId: ORG, now: () => state.now,
    repository: {
      async register(value) {
        calls.register++;
        const existing = records.get(value.runId);
        if (existing) return existing.current && !existing.tombstoned ? structuredClone(existing) : null;
        records.set(value.runId, structuredClone(value)); return structuredClone(value);
      },
      async authorize(runId, tokenHash) {
        calls.authorize++;
        const value = records.get(runId);
        return value?.tokenHash === tokenHash ? structuredClone(value) : null;
      },
      async claimUpload(value, checksum, now) {
        calls.claim++;
        if (!live(value, now)) return { status: "stale" };
        if (checksums.has(value.runId)) return { status: checksums.get(value.runId) === checksum ? "duplicate" : "conflict" };
        if (claims.has(value.runId)) return { status: "busy" };
        const id = `claim-${calls.claim}`; claims.set(value.runId, { id, checksum });
        return { status: "acquired", claimId: id };
      },
      async completeUpload(value, claimId, checksum, now) {
        calls.complete++;
        if (!live(value, now) || claims.get(value.runId)?.id !== claimId || claims.get(value.runId)?.checksum !== checksum) return false;
        assert.equal(checksum, hash(objects.get(audioKey(value))!));
        checksums.set(value.runId, checksum); claims.delete(value.runId);
        jobs.set(value.runId, { organizationId: value.organizationId, meetingId: value.meetingId, generation: value.generation });
        heads.set(value.runId, value.generation); outbox.set(value.runId, "pending"); return true;
      },
      async releaseUpload(value, claimId) {
        if (claims.get(value.runId)?.id === claimId) claims.delete(value.runId);
      },
    },
    storage: {
      async put(key, object) {
        calls.put++; if (state.storageFails) throw new Error(`fixture-private-storage ${ADMIN}`);
        assert.equal(object.contentType, "audio/wav"); objects.set(key, Uint8Array.from(object.body));
      },
    },
    outbox: {
      async dispatch(runId) {
        calls.dispatch++;
        if (state.dispatchFails) throw new Error(`fixture-private-outbox ${ADMIN}`);
        if (outbox.get(runId) === "pending") { outbox.set(runId, "sent"); calls.published++; }
      },
    },
  };
  return { deps, records, checksums, claims, objects, jobs, heads, outbox, calls, state };
}
function unpublished(f: ReturnType<typeof fixture>) {
  assert.equal(f.jobs.size, 0); assert.equal(f.heads.size, 0); assert.equal(f.outbox.size, 0);
  assert.equal(f.calls.published, 0);
}
async function safeResponse(response: Response) {
  assert.equal(response.headers.get("Location"), null);
  const outward = `${await response.text()} ${JSON.stringify(Object.fromEntries(response.headers))}`;
  assert.ok(!outward.includes(ADMIN)); assert.ok(!outward.includes(SIGNING_KEY));
  assert.doesNotMatch(outward, /fixture-private-|Error:|organizations\//);
}

test("only GET /health is public and it performs no repository or storage access", async () => {
  const f = fixture(); f.deps.adminToken = undefined; f.deps.signingKey = undefined; f.deps.organizationId = undefined;
  const response = await handleIngestion(request("/health", "GET", null), f.deps);
  assert.equal(response.status, 200); await safeResponse(response);
  assert.equal((await handleIngestion(request("/health", "POST", null), f.deps)).status, 405);
  assert.ok(Object.values(f.calls).every((count) => count === 0));
});

test("admin authentication and required server configuration fail closed before body reads or repository calls", async () => {
  for (const authorization of [null, "Bearer wrong", ADMIN, `Basic ${ADMIN}`, `Bearer ${ADMIN}-suffix`]) {
    const f = fixture();
    assert.equal((await handleIngestion(forbidBodyReads(registration(undefined, authorization)), f.deps)).status, 401);
    assert.equal(f.calls.register, 0); assert.equal(f.calls.authorize, 0); assert.equal(f.calls.put, 0);
  }
  for (const [field, value] of [
    ["adminToken", undefined], ["adminToken", ""], ["adminToken", "short"], ["signingKey", undefined], ["signingKey", "short"],
    ["organizationId", undefined], ["organizationId", "../other-org"],
  ] as const) {
    const f = fixture(); f.deps[field] = value;
    assert.equal((await handleIngestion(forbidBodyReads(registration()), f.deps)).status, 503, field);
    assert.equal(f.calls.register, 0); assert.equal(f.calls.authorize, 0); assert.equal(f.calls.put, 0);
  }
});

test("admin registration binds an immutable server-owned identity and reissues the same hashed capability on retry", async () => {
  assert.equal(MAX_CAPTURE_AUDIO_BYTES, 20 * 1024 * 1024); assert.equal(CAPTURE_ATTEMPT_TTL_MS, 15 * 60 * 1000);
  const f = fixture(false);
  const response = await handleIngestion(registration(), f.deps); assert.equal(response.status, 201);
  const issued = await response.json() as { runId: string; token: string; uploadPath: string; expiresAt: number };
  assert.equal(issued.runId, RUN); assert.equal(issued.uploadPath, UPLOAD);
  assert.equal(issued.expiresAt, NOW + CAPTURE_ATTEMPT_TTL_MS); assert.match(issued.token, /^[a-f0-9]{64}$/);
  assert.deepEqual(f.records.get(RUN), attempt()); assert.equal(issued.token, tokenFor(attempt()));
  assert.ok(!JSON.stringify([...f.records.values()]).includes(issued.token));
  f.state.now += 1000;
  const retry = await handleIngestion(registration(), f.deps); assert.equal(retry.status, 201);
  assert.deepEqual(await retry.json(), issued); assert.equal(f.records.size, 1);
  assert.equal(f.calls.put, 0); unpublished(f);
  f.records.get(RUN)!.tombstoned = true;
  assert.equal((await handleIngestion(registration(), f.deps)).status, 409);
  f.records.get(RUN)!.tombstoned = false; f.state.now = issued.expiresAt;
  assert.equal((await handleIngestion(registration(), f.deps)).status, 410);
});

test("registration schema, canonical UUIDs and exact internal routes reject caller tenants, object keys and destinations", async () => {
  for (const body of [
    {}, { runId: "../other" }, { runId: RUN.toUpperCase() }, { runId: `${RUN}/audio` },
    { runId: RUN, organizationId: "other-org" }, { runId: RUN, meetingId: OTHER_RUN },
    { runId: RUN, generation: 9 }, { runId: RUN, objectKey: "other/audio" },
    { runId: RUN, url: "https://attacker.example/audio" }, { runId: RUN, maxBytes: 100_000_000 },
  ]) {
    const f = fixture(false);
    assert.equal((await handleIngestion(registration(body), f.deps)).status, 400, JSON.stringify(body));
    assert.equal(f.calls.register, 0); assert.equal(f.calls.put, 0);
  }
  for (const [path, method, status] of [
    [`${REGISTER}?organizationId=other`, "POST", 400], [`${UPLOAD}?url=https://attacker.example`, "PUT", 400],
    ["/upload", "POST", 404], [`${UPLOAD}/extra`, "PUT", 404], [REGISTER, "GET", 405],
    [UPLOAD, "POST", 405],
  ] as const) {
    const f = fixture();
    const response = await handleIngestion(forbidBodyReads(request(path, method, `Bearer ${ADMIN}`)), f.deps);
    assert.equal(response.status, status, `${method} ${path}`); assert.equal(f.calls.put, 0); unpublished(f);
    assert.equal(response.headers.get("Location"), null);
  }
});

test("upload tokens are run-bound and admin credentials cannot replace them before reading audio", async () => {
  for (const authorization of [null, "Bearer wrong", `Bearer ${ADMIN}`, `Basic ${tokenFor(attempt())}`]) {
    const f = fixture();
    const response = await handleIngestion(forbidBodyReads(request(UPLOAD, "PUT", authorization, wav())), f.deps);
    assert.equal(response.status, 401); assert.equal(f.calls.claim, 0); assert.equal(f.calls.put, 0); unpublished(f);
    await safeResponse(response);
  }
  const f = fixture(); f.records.set(OTHER_RUN, attempt(OTHER_RUN));
  assert.equal((await handleIngestion(forbidBodyReads(upload(attempt(), wav(), `${REGISTER}/${OTHER_RUN}/audio`)), f.deps)).status, 401);
  assert.equal(f.calls.put, 0); unpublished(f);
});

test("valid private WAV admission is checksum-idempotent and conflicting replay cannot overwrite or republish", async () => {
  const f = fixture(); const value = attempt(); const bytes = wav();
  const first = await handleIngestion(upload(value, bytes), f.deps); assert.equal(first.status, 202); await safeResponse(first);
  assert.deepEqual([...f.objects.keys()], [audioKey(value)]); assert.deepEqual(f.objects.get(audioKey(value)), bytes);
  assert.deepEqual(f.jobs.get(RUN), { organizationId: ORG, meetingId: RUN, generation: 1 });
  assert.equal(f.heads.get(RUN), 1); assert.equal(f.outbox.get(RUN), "sent");
  assert.equal(f.checksums.get(RUN), hash(bytes)); assert.equal(f.calls.published, 1);
  assert.equal((await handleIngestion(upload(value, bytes), f.deps)).status, 202);
  const conflict = wav(); conflict[44] = 1;
  assert.equal((await handleIngestion(upload(value, conflict), f.deps)).status, 409);
  assert.equal(f.calls.put, 1); assert.equal(f.calls.complete, 1); assert.equal(f.calls.published, 1);
  assert.equal(f.jobs.size, 1); assert.equal(f.outbox.size, 1); assert.deepEqual(f.objects.get(audioKey(value)), bytes);
});

test("WAV validation requires the fixed PCM format, complete samples and exact RIFF and data sizes before private writes", async () => {
  const mutations: Array<(bytes: Uint8Array) => void> = [
    (b) => { b[0] = 0; }, (b) => { b[8] = 0; }, (b) => { b[12] = 0; }, (b) => { b[36] = 0; },
    (b) => { b[4]--; }, (b) => { b[40]--; }, (b) => { b[16] = 18; }, (b) => { b[20] = 3; },
    (b) => { b[22] = 2; }, (b) => { b[24] = 0; }, (b) => { b[28] = 1; },
    (b) => { b[32] = 4; }, (b) => { b[34] = 8; },
  ];
  for (const mutate of mutations) {
    const f = fixture(); const bytes = wav(); mutate(bytes);
    assert.notDeepEqual(bytes, wav(), "invalid WAV mutation must change the valid fixture");
    assert.equal((await handleIngestion(upload(attempt(), bytes), f.deps)).status, 400);
    assert.equal(f.calls.put, 0); assert.equal(f.calls.claim, 0); unpublished(f);
  }
  for (const bytes of [new Uint8Array(), new Uint8Array(43), wav(44), wav(47), Uint8Array.from([...wav(), 0, 0])]) {
    const f = fixture(); assert.equal((await handleIngestion(upload(attempt(), bytes), f.deps)).status, 400);
    assert.equal(f.calls.put, 0); unpublished(f);
  }
  const f = fixture();
  assert.equal((await handleIngestion(upload(attempt(), wav(), UPLOAD, { "Content-Type": "application/octet-stream" }), f.deps)).status, 415);
  assert.equal(f.calls.put, 0); unpublished(f);
});

test("20MiB total byte limit checks declarations before reads and actual bytes independently, accepting the exact boundary", async () => {
  const f = fixture();
  const tooLarge = upload(attempt(), wav(), UPLOAD, { "Content-Length": String(MAX_CAPTURE_AUDIO_BYTES + 1) });
  assert.equal((await handleIngestion(forbidBodyReads(tooLarge), f.deps)).status, 413);
  assert.equal(f.calls.put, 0); unpublished(f);
  for (const declared of ["47", "49", "not-a-number", "-1"]) {
    const g = fixture();
    assert.equal((await handleIngestion(upload(attempt(), wav(), UPLOAD, { "Content-Length": declared }), g.deps)).status, 400);
    assert.equal(g.calls.put, 0); unpublished(g);
  }
  const g = fixture();
  assert.equal((await handleIngestion(upload(attempt(), wav(MAX_CAPTURE_AUDIO_BYTES + 2), UPLOAD, { "Content-Length": "48" }), g.deps)).status, 413);
  assert.equal(g.calls.put, 0); unpublished(g);
  const boundary = fixture();
  assert.equal((await handleIngestion(upload(attempt(), wav(MAX_CAPTURE_AUDIO_BYTES), UPLOAD, { "Content-Length": String(MAX_CAPTURE_AUDIO_BYTES) }), boundary.deps)).status, 202);
  assert.equal(boundary.objects.get(audioKey(attempt()))!.byteLength, MAX_CAPTURE_AUDIO_BYTES);
});

test("expired, stale and deleted attempts cannot read bodies or publish, including invalidation during a private write", async () => {
  for (const kind of ["expired", "stale", "deleted", "wrong-org", "wrong-meeting", "wrong-generation"] as const) {
    const f = fixture(); const record = f.records.get(RUN)!;
    if (kind === "expired") f.state.now = record.expiresAt;
    if (kind === "stale") record.current = false;
    if (kind === "deleted") record.tombstoned = true;
    if (kind === "wrong-org") record.organizationId = "other-org";
    if (kind === "wrong-meeting") record.meetingId = OTHER_RUN;
    if (kind === "wrong-generation") record.generation = 2;
    assert.equal((await handleIngestion(forbidBodyReads(upload(attempt())), f.deps)).status, kind === "expired" ? 410 : 409, kind);
    assert.equal(f.calls.put, 0); unpublished(f);
  }
  for (const kind of ["deleted", "expired"] as const) {
    const f = fixture(); const put = f.deps.storage.put;
    f.deps.storage.put = async (key, object) => {
      await put(key, object);
      if (kind === "deleted") f.records.get(RUN)!.tombstoned = true;
      else f.state.now = f.records.get(RUN)!.expiresAt;
    };
    const response = await handleIngestion(upload(attempt()), f.deps);
    assert.ok([409, 410].includes(response.status)); unpublished(f);
    assert.equal(f.claims.size, 0);
  }
});

test("exclusive upload fencing prevents concurrent overwrite and storage or outbox failures remain safely retryable", async () => {
  const concurrent = fixture(); const put = concurrent.deps.storage.put;
  let entered!: () => void; const started = new Promise<void>((resolve) => { entered = resolve; });
  let finish!: () => void; const gate = new Promise<void>((resolve) => { finish = resolve; });
  concurrent.deps.storage.put = async (key, object) => { entered(); await gate; await put(key, object); };
  const first = handleIngestion(upload(attempt()), concurrent.deps);
  try {
    await Promise.race([started, first.then(() => assert.fail("first upload did not reach storage"))]);
    const different = wav(); different[44] = 1;
    assert.equal((await handleIngestion(upload(attempt(), different), concurrent.deps)).status, 409);
  } finally { finish(); }
  assert.equal((await first).status, 202); assert.equal(concurrent.calls.put, 1); assert.equal(concurrent.calls.published, 1);
  for (const stage of ["storage", "outbox"] as const) {
    const f = fixture(); f.state.storageFails = stage === "storage"; f.state.dispatchFails = stage === "outbox";
    const failed = await handleIngestion(upload(attempt()), f.deps); assert.equal(failed.status, 503); await safeResponse(failed);
    assert.equal(f.calls.published, 0); assert.equal(f.claims.size, 0);
    if (stage === "storage") unpublished(f);
    else { assert.equal(f.jobs.size, 1); assert.equal(f.heads.get(RUN), 1); assert.equal(f.outbox.get(RUN), "pending"); }
    f.state.storageFails = false; f.state.dispatchFails = false;
    assert.equal((await handleIngestion(upload(attempt()), f.deps)).status, 202);
    assert.equal(f.calls.published, 1); assert.equal(f.jobs.size, 1); assert.equal(f.outbox.size, 1);
    assert.equal(f.calls.complete, 1); assert.equal(f.calls.put, stage === "storage" ? 2 : 1);
  }
});
