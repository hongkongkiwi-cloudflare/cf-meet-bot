import assert from "node:assert/strict";
import test from "node:test";
import type { TestContext } from "node:test";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { SQLInputValue } from "node:sqlite";
import { serveMeetingAudio } from "../src/meeting-audio.ts";
import type { AudioEnv, AudioObject, AudioRange } from "../src/meeting-audio.ts";
import type { AuthSession } from "../src/auth.ts";
import { HttpError } from "../src/runtime.ts";
import type { Database, Statement } from "../src/runtime.ts";
import type { AudioManifestV1 } from "../../pipeline/src/audio-manifest.ts";

const NOW = 2_000_000_000_000, DAY = 86_400_000;
const auth: AuthSession = {
  userId: "user", organizationId: "org", role: "member", tokenHash: "session",
  email: "member@example.test", organizationName: "Workspace", csrfToken: "csrf",
};
const prefix = "organizations/org/meetings/meeting/generations/1/";
const legacyKey = `${prefix}audio`;
const manifestKey = `${prefix}audio/manifest.json`;
const chunkKey = (seq: number) => `${prefix}audio/chunks/${seq}.wav`;
const format = { encoding: "pcm_s16le", sampleRate: 16000, channels: 1 } as const;

function wav(samples: number, value: number): Uint8Array {
  const bytes = new Uint8Array(44 + samples * 2);
  const view = new DataView(bytes.buffer);
  bytes.set(new TextEncoder().encode("RIFF")); view.setUint32(4, bytes.length - 8, true);
  bytes.set(new TextEncoder().encode("WAVEfmt "), 8); view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); view.setUint16(22, 1, true); view.setUint32(24, 16000, true);
  view.setUint32(28, 32000, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  bytes.set(new TextEncoder().encode("data"), 36); view.setUint32(40, samples * 2, true);
  bytes.fill(value, 44);
  return bytes;
}
function manifest(): AudioManifestV1 {
  return {
    version: 1, runId: "123e4567-e89b-42d3-a456-426614174000", format: { ...format }, totalSamples: 12,
    chunks: [
      { seq: 0, startSample: 0, sampleCount: 8, wavBytes: 60, sha256: "ab".repeat(32) },
      { seq: 1, startSample: 8, sampleCount: 4, wavBytes: 52, sha256: "cd".repeat(32) },
    ],
  };
}

function fixture(t: TestContext, chunked = false) {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const sqlite = new DatabaseSync(":memory:");
  t.after(() => sqlite.close());
  const migrations = new URL("../../pipeline/migrations/", import.meta.url);
  for (const name of readdirSync(migrations).filter(name => name.endsWith(".sql")).sort()) {
    sqlite.exec(readFileSync(new URL(name, migrations), "utf8"));
  }
  const db: Database = {
    prepare(sql) {
      let values: SQLInputValue[] = [];
      const query: Statement = {
        bind(...args) { values = args as SQLInputValue[]; return query; },
        async first<T>() { return (sqlite.prepare(sql).get(...values) ?? null) as T | null; },
        async all<T>() { return { results: sqlite.prepare(sql).all(...values) as T[] }; },
        async run() { return { meta: { changes: Number(sqlite.prepare(sql).run(...values).changes) } }; },
      };
      return query;
    },
    async batch(queries) {
      sqlite.exec("BEGIN");
      try { const result = []; for (const query of queries) result.push(await query.run()); sqlite.exec("COMMIT"); return result; }
      catch (error) { sqlite.exec("ROLLBACK"); throw error; }
    },
  };
  sqlite.exec(`INSERT INTO users VALUES ('user','subject','member@example.test',1);
    INSERT INTO organizations (id,name) VALUES ('org','Workspace'),('other','Other');
    INSERT INTO memberships VALUES ('org','user','member');
    INSERT INTO meeting_heads VALUES ('org','meeting',1,0);
    INSERT INTO retention_policies VALUES ('org',7,90,${NOW});`);
  sqlite.prepare(`INSERT INTO meeting_jobs
    (organization_id,meeting_id,generation,state,audio_key,transcript_key,summary_key,created_at,audio_expires_at,results_expires_at)
    VALUES ('org','meeting',1,'ready',?,?,?, ?,?,?)`)
    .run(chunked ? manifestKey : legacyKey, `${prefix}transcript.json`, `${prefix}summary.json`, NOW - DAY, NOW + DAY, NOW + 30 * DAY);
  const objects = new Map<string, Uint8Array>([
    [legacyKey, wav(8, 11)], [chunkKey(0), wav(8, 22)], [chunkKey(1), wav(4, 33)],
    [manifestKey, new TextEncoder().encode(JSON.stringify(manifest()))],
  ]);
  const gets: Array<{ key: string; range?: AudioRange }> = [];
  const bufferedAudio: string[] = [];
  let onGet: ((key: string) => void | Promise<void>) | undefined;
  let trailing = false;
  const env: AudioEnv = {
    JOBS: db,
    ARTIFACTS: {
      async get(key, options) {
        gets.push({ key, range: options?.range });
        const bytes = objects.get(key);
        if (!bytes) { await onGet?.(key); return null; }
        const range = options?.range;
        const offset = range && "suffix" in range ? Math.max(0, bytes.length - range.suffix) : range?.offset ?? 0;
        const length = range && "offset" in range ? Math.min(range.length ?? bytes.length - offset, bytes.length - offset) : bytes.length - offset;
        const selected = bytes.slice(offset, offset + Math.max(0, length));
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(selected.slice(0, 7));
            controller.enqueue(selected.slice(7));
            if (trailing && key !== manifestKey) controller.enqueue(new Uint8Array([99, 98, 97]));
            controller.close();
          },
        });
        const object: AudioObject = {
          size: bytes.length, body, ...(range ? { range: { offset, length } } : {}),
          async arrayBuffer() {
            if (key !== manifestKey) { bufferedAudio.push(key); throw new Error("Audio must be streamed, not buffered"); }
            return Uint8Array.from(bytes).buffer;
          },
        };
        await onGet?.(key);
        return object;
      },
    },
  };
  return {
    env, sqlite, objects, gets, bufferedAudio,
    onGet(callback: (key: string) => void | Promise<void>) { onGet = callback; },
    appendUndeclaredBytes() { trailing = true; },
  };
}

function request(query = "", range?: string, method = "GET"): Request {
  return new Request(`https://app.example.test/api/meetings/meeting/audio${query}`, { method, headers: range ? { Range: range } : {} });
}
async function serve(f: ReturnType<typeof fixture>, req = request(), id = "meeting", session = auth): Promise<Response> {
  try { return await serveMeetingAudio(f.env, session, id, req); }
  catch (error) {
    if (!(error instanceof HttpError)) throw error;
    return Response.json({ error: error.message }, { status: error.status });
  }
}
function privateHeaders(response: Response): void {
  assert.match(response.headers.get("cache-control") ?? "", /(?:^|,\s*)no-store(?:,|$)/i);
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.equal(response.headers.get("location"), null);
}
async function assertAudio(response: Response, expected: Uint8Array, status = 200, fullSize = expected.length, offset = 0): Promise<void> {
  assert.equal(response.status, status);
  privateHeaders(response);
  assert.equal(response.headers.get("content-type")?.split(";")[0], "audio/wav");
  assert.equal(response.headers.get("accept-ranges"), "bytes");
  assert.equal(response.headers.get("content-length"), String(expected.length));
  const disposition = response.headers.get("content-disposition") ?? "";
  assert.match(disposition, /^(?:inline|attachment);\s*filename="[A-Za-z0-9_-]+\.wav"$/);
  assert.equal(response.headers.get("content-range"), status === 206 ? `bytes ${offset}-${offset + expected.length - 1}/${fullSize}` : null);
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), expected);
}

test("private audio serves legacy WAVs or relative chunk descriptors without joining WAV files", async t => {
  await t.test("legacy reads the current canonical generation as a stream for every live role", async t => {
    const f = fixture(t);
    f.sqlite.exec(`INSERT INTO calendar_events (organization_id,id,google_event_id,title,start_time,end_time,status,synced_at)
      VALUES ('org','meeting','event','Unsafe / title','2030-01-01T10:00:00Z','2030-01-01T11:00:00Z','confirmed',1)`);
    for (const role of ["owner", "admin", "member"]) {
      f.sqlite.prepare("UPDATE memberships SET role = ?").run(role);
      await assertAudio(await serve(f), f.objects.get(legacyKey)!);
    }
    assert.deepEqual(f.gets.map(get => get.key), [legacyKey, legacyKey, legacyKey]);
    assert.deepEqual(f.bufferedAudio, []);
  });
  await t.test("chunked default is a private descriptor and part selection streams only that WAV", async t => {
    const f = fixture(t, true);
    const response = await serve(f);
    assert.equal(response.status, 200); privateHeaders(response);
    assert.equal(response.headers.get("content-type")?.split(";")[0], "application/json");
    const descriptor = await response.json();
    assert.deepEqual(descriptor, {
      format, totalSamples: 12,
      parts: [
        { seq: 0, startSample: 0, sampleCount: 8, url: "/api/meetings/meeting/audio?part=0" },
        { seq: 1, startSample: 8, sampleCount: 4, url: "/api/meetings/meeting/audio?part=1" },
      ],
    });
    assert.deepEqual(f.gets.map(get => get.key), [manifestKey]);
    for (const part of descriptor.parts) {
      assert.equal(new URL(part.url, request().url).origin, new URL(request().url).origin);
      await assertAudio(await serve(f, request(`?part=${part.seq}`)), f.objects.get(chunkKey(part.seq))!);
    }
    assert.deepEqual(f.gets.filter(get => get.key !== manifestKey).map(get => get.key), [chunkKey(0), chunkKey(1)]);
    assert.deepEqual(f.bufferedAudio, []);
  });
});

test("audio byte ranges preserve R2 full size, reject invalid ranges, and bound streamed bytes", async t => {
  for (const chunked of [false, true]) await t.test(chunked ? "chunk ranges" : "legacy ranges", async t => {
    const f = fixture(t, chunked), key = chunked ? chunkKey(1) : legacyKey;
    const query = chunked ? "?part=1" : "", bytes = f.objects.get(key)!;
    for (const [range, start, end] of [
      ["bytes=2-9", 2, 10], ["bytes=44-", 44, bytes.length], ["bytes=-4", bytes.length - 4, bytes.length],
      ["bytes=0-999", 0, bytes.length],
    ] as const) {
      await assertAudio(await serve(f, request(query, range)), bytes.slice(start, end), 206, bytes.length, start);
      assert.ok(f.gets.at(-1)?.range, "valid ranges must select a bounded R2 read");
    }
    for (const range of [`bytes=${bytes.length}-`, "bytes=9-2", "bytes=-0", "bytes=0-1,3-4", "bytes=nope", "items=0-1"]) {
      const response = await serve(f, request(query, range));
      assert.equal(response.status, 416, range);
      privateHeaders(response);
      assert.equal(response.headers.get("content-range"), `bytes */${bytes.length}`);
      assert.equal(response.headers.get("accept-ranges"), "bytes");
      assert.notEqual(response.headers.get("content-type")?.split(";")[0], "audio/wav");
    }
    assert.deepEqual(f.bufferedAudio, []);
  });
  await t.test("a stream cannot release bytes beyond its declared selection", async t => {
    const f = fixture(t, true); f.appendUndeclaredBytes();
    for (const range of [undefined, "bytes=2-9"]) {
      const response = await serve(f, request("?part=0", range));
      assert.equal(response.status, range ? 206 : 200);
      const limit = range ? 8 : f.objects.get(chunkKey(0))!.length;
      assert.equal(response.headers.get("content-length"), String(limit));
      const reader = response.body!.getReader();
      let delivered = 0;
      try {
        while (true) { const item = await reader.read(); if (item.done) break; delivered += item.value.byteLength; }
      } catch (error) { assert.ok(error instanceof Error, "a body-length mismatch may fail the stream"); }
      finally { reader.releaseLock(); }
      assert.ok(delivered <= limit, `released ${delivered} bytes for a declared ${limit}-byte body`);
    }
    assert.deepEqual(f.bufferedAudio, []);
  });
});

test("audio authorizes live tenant membership and retention before storage and after awaited reads", async t => {
  const denied = [
    { name: "revoked membership", sql: "DELETE FROM memberships", status: 403 },
    { name: "missing current head", sql: "DELETE FROM meeting_heads", status: 404 },
    { name: "changed generation", sql: "UPDATE meeting_heads SET generation = 2", status: 404 },
    { name: "head tombstone", sql: "UPDATE meeting_heads SET tombstoned = 1", status: 404 },
    { name: "job tombstone", sql: "UPDATE meeting_jobs SET tombstoned = 1", status: 404 },
    { name: "not ready", sql: "UPDATE meeting_jobs SET state = 'transcribed'", status: 404 },
    { name: "deletion requested", sql: `INSERT INTO deleted_meetings VALUES ('org','meeting',${NOW})`, status: 404 },
    { name: "audio erased", sql: `UPDATE meeting_jobs SET audio_deleted_at = ${NOW}`, status: 410 },
    { name: "audio expiry boundary", sql: `UPDATE meeting_jobs SET audio_expires_at = ${NOW}`, status: 410 },
    { name: "policy fallback expiry", sql: `UPDATE meeting_jobs SET audio_expires_at = NULL, created_at = ${NOW - 2 * DAY}; UPDATE retention_policies SET audio_days = 2`, status: 410 },
    { name: "default fallback expiry", sql: `UPDATE meeting_jobs SET audio_expires_at = NULL, created_at = ${NOW - 7 * DAY}; DELETE FROM retention_policies`, status: 410 },
  ];
  for (const state of denied) await t.test(`before R2: ${state.name}`, async t => {
    const f = fixture(t); f.sqlite.exec(state.sql);
    assert.equal((await serve(f)).status, state.status);
    assert.deepEqual(f.gets, [], "unauthorized or expired audio must not access R2");
  });
  await t.test("foreign and missing meetings never probe private storage", async t => {
    const f = fixture(t);
    f.sqlite.exec(`INSERT INTO meeting_heads VALUES ('other','foreign',1,0);
      INSERT INTO meeting_jobs (organization_id,meeting_id,generation,state,audio_key,transcript_key,summary_key,created_at,audio_expires_at)
      VALUES ('other','foreign',1,'ready','organizations/other/meetings/foreign/generations/1/audio','transcript','summary',${NOW - DAY},${NOW + DAY})`);
    for (const id of ["foreign", "missing"]) assert.equal((await serve(f, request(), id)).status, 404);
    assert.deepEqual(f.gets, []);
  });
  for (const chunked of [false, true]) {
    const readKeys = chunked ? [manifestKey, chunkKey(1)] : [legacyKey];
    for (const readKey of readKeys) for (const state of denied.slice(0, 9)) await t.test(`after ${readKey.split("/").at(-1)} read: ${state.name}`, async t => {
      const f = fixture(t, chunked);
      let release!: () => void, entered!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const reading = new Promise<void>(resolve => { entered = resolve; });
      f.onGet(async key => { if (key === readKey) { entered(); await gate; } });
      const pending = serve(f, request(chunked ? "?part=1" : ""));
      try {
        await Promise.race([reading, pending.then(() => { throw new Error("Audio returned before the expected R2 read"); })]);
        f.sqlite.exec(state.sql);
      } finally { release(); }
      assert.equal((await pending).status, state.status);
      if (readKey === manifestKey) assert.deepEqual(f.gets.map(get => get.key), [manifestKey], "revocation during manifest read must prevent the chunk read");
      assert.deepEqual(f.bufferedAudio, []);
    });
  }
  await t.test("explicit future expiry takes precedence over an old creation date", async t => {
    const f = fixture(t); f.sqlite.exec(`UPDATE meeting_jobs SET created_at = ${NOW - 8 * DAY}`);
    await assertAudio(await serve(f), f.objects.get(legacyKey)!);
  });
});

test("audio rejects unsafe selectors, noncanonical references and invalid manifests without reading arbitrary keys", async t => {
  await t.test("only canonical part numbers and GET are admitted", async t => {
    const f = fixture(t, true);
    for (const part of ["-1", "18", "01", "+1", "1.0", "1e0", "", "../audio", "https://storage.example.test/private.wav"]) {
      const response = await serve(f, request(`?part=${encodeURIComponent(part)}`));
      assert.equal(response.status, 400, part);
    }
    for (const query of ["?part=0&part=1", "?key=organizations/other/audio", "?url=https://storage.example.test/private.wav"]) {
      assert.equal((await serve(f, request(query))).status, 400, query);
    }
    for (const id of ["../other", "meeting/../../other", "meeting\r\nX-Header: injected"]) {
      assert.equal((await serve(f, request(), id)).status, 404);
    }
    for (const method of ["HEAD", "POST"]) assert.equal((await serve(f, request("", undefined, method))).status, 405);
    assert.deepEqual(f.gets, []);
  });
  await t.test("a canonical selector still has to exist in the validated manifest", async t => {
    const f = fixture(t, true);
    assert.equal((await serve(f, request("?part=2"))).status, 404);
    assert.deepEqual(f.gets.map(get => get.key), [manifestKey]);
  });
  await t.test("R2 reads never follow database-supplied foreign keys, traversal, or public URLs", async t => {
    const f = fixture(t);
    for (const key of [
      "organizations/other/meetings/meeting/generations/1/audio", `${prefix}audio/../summary.json`,
      `${prefix}audio/chunks/0.wav`, `${prefix.replace("generations/1/", "generations/2/")}audio`,
      "https://storage.example.test/private.wav",
    ]) {
      f.sqlite.prepare("UPDATE meeting_jobs SET audio_key = ?").run(key);
      const response = await serve(f);
      assert.ok(response.status >= 400, key);
      assert.equal(response.headers.get("location"), null);
    }
    assert.deepEqual(f.gets, []);
  });
  await t.test("invalid and oversized manifests never produce a descriptor or fetch chunk bytes", async t => {
    const f = fixture(t, true);
    for (const value of [
      { ...manifest(), totalSamples: 13 },
      { ...manifest(), chunks: [{ ...manifest().chunks[0], url: "https://storage.example.test/private.wav" }] },
      { ...manifest(), extra: "x".repeat(65_536) },
    ]) {
      f.gets.length = 0;
      f.objects.set(manifestKey, new TextEncoder().encode(JSON.stringify(value)));
      const response = await serve(f, request("?part=0"));
      assert.ok(response.status >= 400);
      assert.deepEqual(f.gets.map(get => get.key), [manifestKey]);
    }
  });
  await t.test("missing objects return 404 without leaking another artifact", async t => {
    const f = fixture(t); f.objects.delete(legacyKey);
    assert.equal((await serve(f)).status, 404);
    assert.deepEqual(f.gets.map(get => get.key), [legacyKey]);
  });
});
