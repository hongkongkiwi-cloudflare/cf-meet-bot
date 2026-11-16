import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { validateAudioManifest } from "../src/audio-manifest.ts";
import type { AudioManifestV1 } from "../src/audio-manifest.ts";
import { processMeeting } from "../src/pipeline.ts";
import type { JobRepository, MeetingJob, MeetingRecord, PipelineDependencies, Summary, Transcript } from "../src/contracts.ts";

const job: MeetingJob = { organizationId: "org", meetingId: "meeting", generation: 3 };
const prefix = "organizations/org/meetings/meeting/generations/3/";
const manifestKey = `${prefix}audio/manifest.json`;
const transcriptKey = `${prefix}transcript.json`;
const summaryKey = `${prefix}summary.json`;
const chunkKey = (seq: number): string => `${prefix}audio/chunks/${seq}.wav`;
const checkpointKey = (seq: number): string => `${prefix}transcription/chunks/${seq}.json`;
const json = (value: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(value));
const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const decode = (bytes: Uint8Array): unknown => JSON.parse(new TextDecoder().decode(bytes));
const local: Transcript[] = [
  { segments: [{ id: "s1", startMs: 0, endMs: 1.0625, text: "Ship the draft.", speaker: "speaker-0" }] },
  { segments: [{ id: "s1", startMs: 0, endMs: 1, text: "Review the draft.", speaker: "speaker-0" }] },
];
const assembled: Transcript = { segments: [
  { id: "c0:s1", startMs: 0, endMs: 1.0625, text: "Ship the draft.", speaker: "c0:speaker-0" },
  { id: "c1:s1", startMs: 1.0625, endMs: 2.0625, text: "Review the draft.", speaker: "c1:speaker-0" },
] };
function summaryFor(transcript: Transcript): Summary {
  return {
    overview: "Draft discussion.",
    decisions: [{ text: "Ship the draft.", evidence: [transcript.segments[0].id] }],
    actions: transcript.segments.length > 1 ? [{ text: "Review the draft.", evidence: [transcript.segments[1].id], owner: null, due: null }] : [],
  };
}
function wav(sampleCount: number, seed: number): Uint8Array {
  const bytes = new Uint8Array(44 + 2 * sampleCount);
  const view = new DataView(bytes.buffer);
  for (const [offset, text] of [[0, "RIFF"], [8, "WAVE"], [12, "fmt "], [36, "data"]] as const) bytes.set(new TextEncoder().encode(text), offset);
  view.setUint32(4, bytes.length - 8, true); view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, 16_000, true); view.setUint32(28, 32_000, true);
  view.setUint16(32, 2, true); view.setUint16(34, 16, true); view.setUint32(40, sampleCount * 2, true);
  for (let i = 0; i < sampleCount; i++) view.setInt16(44 + 2 * i, seed + i, true);
  return bytes;
}

type Entry = { bytes: Uint8Array; contentType: string; size?: number };
function fixture(mode: "manifest" | "legacy" = "manifest") {
  const audio = [wav(17, 0), wav(16, 100)];
  const manifest: AudioManifestV1 = {
    version: 1, runId: "123e4567-e89b-42d3-a456-426614174000",
    format: { encoding: "pcm_s16le", sampleRate: 16_000, channels: 1 }, totalSamples: 33,
    chunks: audio.map((bytes, seq) => ({ seq, startSample: seq === 0 ? 0 : 17, sampleCount: seq === 0 ? 17 : 16, wavBytes: bytes.length, sha256: sha256(bytes) })),
  };
  const record: MeetingRecord = {
    ...job, claimId: "claim-0", state: "pending", tombstoned: false,
    audioKey: mode === "manifest" ? manifestKey : `${prefix}audio`, transcriptKey: null,
  };
  const objects = new Map<string, Entry>(audio.map((bytes, seq) => [chunkKey(seq), { bytes, contentType: "audio/wav" }]));
  // Supplied property order is deliberately different from the canonical checkpoint digest input.
  const supplied = { chunks: manifest.chunks, totalSamples: manifest.totalSamples, format: manifest.format, runId: manifest.runId, version: manifest.version };
  objects.set(manifestKey, { bytes: json(supplied), contentType: "application/json" });
  objects.set(`${prefix}audio`, { bytes: audio[0], contentType: "audio/wav" });
  const events: string[] = [];
  const calls = { claim: 0, transcribe: [] as number[], summarize: 0, renew: 0, release: 0, ready: 0 };
  const state = {
    current: true, renewable: true, failPut: "", failSummary: null as Error | null,
    expected: structuredClone(mode === "manifest" ? assembled : local[0]),
    published: null as { transcriptKey: string; summaryKey: string } | null,
    hook: async (_event: string): Promise<void> => {},
  };
  const event = async (name: string): Promise<void> => { events.push(name); await state.hook(name); };
  const identity = (actual: MeetingJob, claimId?: string): void => {
    assert.deepEqual(actual, job); if (claimId !== undefined) assert.equal(claimId, record.claimId);
  };
  const repository: JobRepository & { renew(job: MeetingJob, claimId: string): Promise<boolean> } = {
    async claim(actual) { identity(actual); record.claimId = `claim-${++calls.claim}`; return structuredClone(record); },
    async isCurrent(actual, claimId) { identity(actual, claimId); return state.current && !record.tombstoned; },
    async renew(actual, claimId) { identity(actual, claimId); calls.renew++; await event("renew"); return state.renewable && state.current && !record.tombstoned; },
    async saveTranscript(actual, claimId, key) {
      identity(actual, claimId); assert.equal(key, transcriptKey); await event("saveTranscript");
      if (!state.current || record.tombstoned) return false;
      assert.deepEqual(decode(objects.get(key)!.bytes), state.expected);
      record.transcriptKey = key; record.state = "transcribed"; return true;
    },
    async markReady(actual, claimId, output) {
      identity(actual, claimId); calls.ready++; await event("markReady");
      if (!state.current || record.tombstoned) return false;
      state.published = structuredClone(output); record.state = "ready"; return true;
    },
    async release(actual, claimId) { identity(actual, claimId); calls.release++; await event("release"); },
  };
  const deps: PipelineDependencies = {
    repository, recoverArtifacts: true,
    storage: {
      async get(key) {
        await event(`get:${key}`); const entry = objects.get(key); if (!entry) return null;
        return { size: entry.size ?? entry.bytes.length, contentType: entry.contentType,
          async arrayBuffer() { await event(`read:${key}`); return Uint8Array.from(entry.bytes).buffer; } };
      },
      async put(key, object) {
        await event(`put:${key}`); const old = objects.get(key);
        if (old) { assert.equal(object.contentType, old.contentType, "immutable content type"); assert.deepEqual(object.body, old.bytes, "immutable bytes"); }
        else objects.set(key, { bytes: Uint8Array.from(object.body), contentType: object.contentType });
        if (state.failPut === key) { state.failPut = ""; throw new Error("Injected checkpoint publication failure"); }
      },
    },
    transcriber: { async transcribe(input) {
      const seq = audio.findIndex(bytes => Buffer.from(bytes).equals(Buffer.from(input.bytes)));
      assert.ok(seq >= 0, "only seeded WAV bytes reach inference"); assert.equal(input.contentType, "audio/wav");
      calls.transcribe.push(seq); await event(`transcribe:${seq}`); return structuredClone(local[seq]);
    } },
    summarizer: { async summarize(actual) {
      calls.summarize++; await event("summarize"); assert.deepEqual(actual, state.expected);
      assert.equal(record.state, "transcribed"); assert.equal(record.transcriptKey, transcriptKey);
      assert.deepEqual(decode(objects.get(transcriptKey)!.bytes), state.expected, "transcript is durable before summary inference");
      if (state.failSummary) throw state.failSummary;
      return JSON.stringify(summaryFor(actual));
    } },
  };
  return { deps, record, objects, audio, manifest, calls, events, state };
}
const writes = (events: string[]): string[] => events.filter(event => event.startsWith("put:"));
function assertUnpublished(f: ReturnType<typeof fixture>): void {
  assert.equal(f.state.published, null); assert.notEqual(f.record.state, "ready"); assert.equal(f.calls.ready, 0);
}

test("canonical manifest orchestration persists offset, chunk-scoped outputs and recovers checkpoints on retry", async t => {
  await t.test("two chunks publish the assembled transcript before its evidence-linked summary", async () => {
    const f = fixture();
    assert.deepEqual(await processMeeting(job, f.deps), { status: "ready" });
    assert.deepEqual(f.calls.transcribe, [0, 1]); assert.equal(f.calls.summarize, 1); assert.ok(f.calls.renew > 0);
    assert.ok(!f.events.includes(`get:${prefix}audio`), "manifest selection cannot fall back to the legacy audio object");
    assert.deepEqual(decode(f.objects.get(transcriptKey)!.bytes), assembled);
    assert.deepEqual(decode(f.objects.get(summaryKey)!.bytes), summaryFor(assembled));
    assert.deepEqual(f.state.published, { transcriptKey, summaryKey });
    assert.ok(f.events.indexOf("saveTranscript") < f.events.indexOf("summarize"));
    for (let seq = 0; seq < 2; seq++) assert.deepEqual(decode(f.objects.get(checkpointKey(seq))!.bytes), {
      version: 1, manifestSha256: sha256(json(validateAudioManifest(f.manifest))), seq,
      chunkSha256: f.manifest.chunks[seq].sha256, transcript: local[seq],
    });
    assert.equal(f.calls.release, 1);
  });
  await t.test("orphan checkpoint and transcribed summary retries do not reinfer durable work", async () => {
    const f = fixture(); f.state.failPut = checkpointKey(0);
    await assert.rejects(processMeeting(job, f.deps), /Injected checkpoint publication failure/);
    assert.deepEqual(f.calls.transcribe, [0]); assert.equal(f.calls.summarize, 0); assertUnpublished(f);
    const checkpoint = Uint8Array.from(f.objects.get(checkpointKey(0))!.bytes);
    f.objects.delete(chunkKey(0)); f.events.length = 0;
    const failure = new Error("Summary temporarily unavailable"); f.state.failSummary = failure;
    await assert.rejects(processMeeting(job, f.deps), error => error === failure);
    assert.deepEqual(f.calls.transcribe, [0, 1]); assert.equal(f.record.state, "transcribed");
    assert.ok(!f.events.includes(`get:${chunkKey(0)}`)); assert.ok(!writes(f.events).includes(`put:${checkpointKey(0)}`));
    assert.deepEqual(f.objects.get(checkpointKey(0))!.bytes, checkpoint); assertUnpublished(f);
    for (const key of [manifestKey, chunkKey(1), `${prefix}audio`]) f.objects.delete(key);
    f.events.length = 0; f.state.failSummary = null;
    assert.deepEqual(await processMeeting(job, f.deps), { status: "ready" });
    assert.deepEqual(f.calls.transcribe, [0, 1]); assert.equal(f.calls.summarize, 2); assert.equal(f.calls.release, 3);
    assert.deepEqual(f.events.filter(event => event.startsWith("get:")), [`get:${transcriptKey}`, `get:${summaryKey}`]);
  });
});

test("audioKey alone selects canonical manifest or unchanged legacy audio and rejects supplied locations", async t => {
  await t.test("legacy audio ignores an available manifest and retains unscoped provider output", async () => {
    const f = fixture("legacy");
    assert.deepEqual(await processMeeting(job, f.deps), { status: "ready" });
    assert.deepEqual(f.calls.transcribe, [0]); assert.deepEqual(decode(f.objects.get(transcriptKey)!.bytes), local[0]);
    assert.deepEqual(decode(f.objects.get(summaryKey)!.bytes), summaryFor(local[0]));
    assert.ok(!f.events.some(event => event.includes("/audio/manifest.json") || event.includes("/audio/chunks/") || event.includes("/transcription/chunks/")));
  });
  await t.test("noncanonical record keys are stale before any object access", async () => {
    for (const key of [`${prefix}audio/other.json`, `${prefix}audio/../audio/manifest.json`, manifestKey.replace("/3/", "/2/"), manifestKey.replace("/org/", "/other/"), "https://untrusted.example/audio/manifest.json"]) {
      const f = fixture(); f.record.audioKey = key;
      assert.deepEqual(await processMeeting(job, f.deps), { status: "skipped", reason: "stale" });
      assert.deepEqual(f.events, ["release"]); assert.deepEqual(f.calls.transcribe, []); assert.equal(f.calls.summarize, 0); assertUnpublished(f);
    }
  });
  await t.test("manifest and chunk objectKey or URL fields fail closed before audio or inference", async () => {
    for (const level of ["manifest", "chunk"]) for (const field of ["objectKey", "url"]) {
      const f = fixture(); const input = structuredClone(f.manifest);
      Object.assign(level === "manifest" ? input : input.chunks[0], { [field]: "https://untrusted.example/audio.wav" });
      f.objects.set(manifestKey, { bytes: json(input), contentType: "application/json" });
      await assert.rejects(processMeeting(job, f.deps), /manifest/i);
      assert.deepEqual(f.calls.transcribe, []); assert.equal(f.calls.summarize, 0); assert.deepEqual(writes(f.events), []);
      assert.ok(!f.events.some(event => event.startsWith("get:") && (event.includes("/audio/chunks/") || event.includes("https://"))));
      assertUnpublished(f); assert.equal(f.calls.release, 1);
    }
  });
});

test("manifest processing respects deletion and claim renewal fences across awaited work", async t => {
  for (const point of [`read:${manifestKey}`, "transcribe:0", "summarize"]) await t.test(`deletion during ${point}`, async () => {
    const f = fixture();
    let entered!: () => void; const inFlight = new Promise<void>(resolve => { entered = resolve; });
    let finish!: () => void; const gate = new Promise<void>(resolve => { finish = resolve; });
    f.state.hook = async event => { if (event === point) { entered(); await gate; } };
    const processing = processMeeting(job, f.deps);
    await Promise.race([inFlight, processing.then(() => assert.fail(`did not reach ${point}`))]);
    f.state.current = false; f.record.tombstoned = true; const before = f.events.length; finish();
    assert.deepEqual(await processing, { status: "skipped", reason: "stale" });
    assert.deepEqual(f.events.slice(before), ["release"], "no further storage, inference, renewal or publication after deletion");
    assert.deepEqual(f.calls.transcribe, point === `read:${manifestKey}` ? [] : point === "transcribe:0" ? [0] : [0, 1]);
    assert.equal(f.calls.summarize, point === "summarize" ? 1 : 0); assert.equal(f.calls.release, 1); assertUnpublished(f);
  });
  await t.test("failed renewal loses the fence even when isCurrent remains true", async () => {
    const f = fixture(); f.state.renewable = false;
    assert.deepEqual(await processMeeting(job, f.deps), { status: "skipped", reason: "stale" });
    assert.ok(f.calls.renew > 0, "must attempt claim renewal for chunk work"); assert.ok(f.state.current);
    assert.deepEqual(f.calls.transcribe, []); assert.equal(f.calls.summarize, 0); assert.deepEqual(writes(f.events), []); assertUnpublished(f);
  });
});

test("transcribed retries load the full bounded assembled transcript without audio or transcription", async t => {
  const limit = 2 * 1024 * 1024;
  for (const size of [1024 * 1024 + 1, limit]) await t.test(`accepts ${size} UTF-8 bytes`, async () => {
    // The legacy selector isolates the persisted-transcript limit from manifest admission.
    const f = fixture("legacy"); f.record.state = "transcribed"; f.record.transcriptKey = transcriptKey;
    const transcript = structuredClone(assembled); const padding = size - json(transcript).length;
    transcript.segments[0].text += "a".repeat(padding); f.state.expected = transcript;
    const bytes = json(transcript); assert.equal(bytes.length, size);
    f.objects.clear(); f.objects.set(transcriptKey, { bytes, contentType: "application/json" });
    assert.deepEqual(await processMeeting(job, f.deps), { status: "ready" });
    assert.deepEqual(f.calls.transcribe, []); assert.equal(f.calls.summarize, 1);
    assert.deepEqual(f.events.filter(event => event.startsWith("get:")), [`get:${transcriptKey}`, `get:${summaryKey}`]);
    assert.deepEqual(writes(f.events), [`put:${summaryKey}`]); assert.equal(f.calls.release, 1);
  });
  await t.test("rejects declared and dishonest actual sizes above 2 MiB before summary", async () => {
    for (const declared of [limit + 1, limit]) {
      const f = fixture("legacy"); f.record.state = "transcribed"; f.record.transcriptKey = transcriptKey;
      const transcript = structuredClone(assembled); transcript.segments[0].text += "a".repeat(limit + 1 - json(transcript).length);
      const bytes = json(transcript); assert.equal(bytes.length, limit + 1);
      f.objects.clear(); f.objects.set(transcriptKey, { bytes, size: declared, contentType: "application/json" });
      await assert.rejects(processMeeting(job, f.deps), /transcript|artifact|size|limit/i);
      if (declared > limit) assert.ok(!f.events.includes(`read:${transcriptKey}`), "reject oversized metadata before allocating its body");
      assert.deepEqual(f.calls.transcribe, []); assert.equal(f.calls.summarize, 0); assert.deepEqual(writes(f.events), []); assertUnpublished(f);
    }
  });
});
