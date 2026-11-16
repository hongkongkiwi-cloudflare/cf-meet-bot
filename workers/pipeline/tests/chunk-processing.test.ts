import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { audioChunkKey, validateAudioManifest } from "../src/audio-manifest.ts";
import type { AudioManifestV1 } from "../src/audio-manifest.ts";
import { transcribeChunkedAudio } from "../src/chunk-processing.ts";
import type { MeetingJob, PrivateStorage, Transcript } from "../src/contracts.ts";

const job: MeetingJob = { organizationId: "org", meetingId: "meeting", generation: 3 };
const prefix = "organizations/org/meetings/meeting/generations/3/";
const LIMIT = 2 * 1024 * 1024;
const json = (value: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(value));
const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const checkpointKey = (seq: number): string => `${prefix}transcription/chunks/${seq}.json`;
const local = (text = "Review.", speaker: string | null = "speaker"): Transcript => ({
  segments: [{ id: "s1", startMs: 0, endMs: 1, text, speaker }],
});

function wav(sampleCount: number, seed: number): Uint8Array {
  const bytes = new Uint8Array(44 + 2 * sampleCount);
  const view = new DataView(bytes.buffer);
  for (const [offset, text] of [[0, "RIFF"], [8, "WAVE"], [12, "fmt "], [36, "data"]] as const) {
    bytes.set(new TextEncoder().encode(text), offset);
  }
  view.setUint32(4, bytes.length - 8, true); view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, 16_000, true); view.setUint32(28, 32_000, true);
  view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  view.setUint32(40, sampleCount * 2, true);
  for (let i = 0; i < sampleCount; i++) view.setInt16(44 + i * 2, seed + i, true);
  return bytes;
}

type Entry = { bytes: Uint8Array; contentType: string; size?: number };
function fixture(counts = [17, 16]) {
  const audio = counts.map((count, seq) => wav(count, seq * 100));
  let startSample = 0;
  const manifest: AudioManifestV1 = {
    version: 1, runId: "123e4567-e89b-42d3-a456-426614174000",
    format: { encoding: "pcm_s16le", sampleRate: 16_000, channels: 1 },
    totalSamples: counts.reduce((sum, count) => sum + count, 0),
    chunks: counts.map((sampleCount, seq) => {
      const chunk = { seq, startSample, sampleCount, wavBytes: audio[seq].length, sha256: sha256(audio[seq]) };
      startSample += sampleCount;
      return chunk;
    }),
  };
  const objects = new Map<string, Entry>(audio.map((bytes, seq) => [audioChunkKey(job, seq), { bytes, contentType: "audio/wav" }]));
  const events: string[] = [];
  const calls: Array<{ bytes: Uint8Array; contentType: string }> = [];
  const results = counts.map((_, seq) => local(`Chunk ${seq}.`, seq === 0 ? null : "speaker"));
  const state = {
    current: true, renews: 0, failPublish: "",
    hook: async (_event: string): Promise<void> => {},
    provider: async (seq: number): Promise<Transcript> => structuredClone(results[seq]),
    renew: async (): Promise<boolean> => true,
  };
  const event = async (name: string): Promise<void> => { events.push(name); await state.hook(name); };
  const storage: PrivateStorage = {
    async get(key) {
      await event(`get:${key}`);
      const entry = objects.get(key);
      if (!entry) return null;
      return {
        size: entry.size ?? entry.bytes.length, contentType: entry.contentType,
        async arrayBuffer() { await event(`read:${key}`); return Uint8Array.from(entry.bytes).buffer; },
      };
    },
    async put(key, object) {
      await event(`put:${key}`);
      const old = objects.get(key);
      if (old) {
        assert.equal(object.contentType, old.contentType, "immutable content type");
        assert.deepEqual(object.body, old.bytes, "immutable bytes");
      } else objects.set(key, { bytes: Uint8Array.from(object.body), contentType: object.contentType });
      if (state.failPublish === key) { state.failPublish = ""; throw new Error("Injected checkpoint publication failure"); }
    },
  };
  const deps = {
    storage,
    transcriber: {
      async transcribe(input: { bytes: Uint8Array; contentType: string }): Promise<Transcript> {
        const seq = calls.length;
        calls.push({ bytes: Uint8Array.from(input.bytes), contentType: input.contentType });
        await event(`provider:${seq}`);
        return state.provider(seq);
      },
    },
    async isCurrent() { return state.current; },
    async renew() { state.renews++; await event("renew"); return state.renew(); },
  };
  const envelope = (seq: number, transcript = results[seq]) => ({
    version: 1, manifestSha256: sha256(json(validateAudioManifest(manifest))), seq,
    chunkSha256: manifest.chunks[seq].sha256, transcript,
  });
  const seedCheckpoint = (seq: number, value: unknown = envelope(seq)): void => {
    objects.set(checkpointKey(seq), { bytes: json(value), contentType: "application/json" });
  };
  return { manifest, audio, objects, events, calls, results, state, deps, envelope, seedCheckpoint };
}

function normalized(transcripts: Transcript[], manifest: AudioManifestV1): Transcript {
  return { segments: transcripts.flatMap((transcript, seq) => transcript.segments.map(segment => ({
    id: `c${seq}:${segment.id}`, startMs: segment.startMs + manifest.chunks[seq].startSample / 16,
    endMs: segment.endMs + manifest.chunks[seq].startSample / 16, text: segment.text,
    speaker: segment.speaker === null ? null : `c${seq}:${segment.speaker}`,
  }))) };
}

const puts = (events: string[]): string[] => events.filter(event => event.startsWith("put:"));

test("processes verified chunks sequentially, checkpoints local results and preserves sample offsets and speaker scope", async () => {
  const f = fixture();
  f.results[0].segments[0].endMs = 17 / 16;
  f.results[1].segments.push({ id: "s2", startMs: 1, endMs: 1, text: "Boundary.", speaker: "speaker" });
  f.state.provider = async seq => {
    assert.equal(f.events.filter(event => event.startsWith("read:") && event.endsWith(".wav")).length, seq + 1);
    if (seq > 0) assert.ok(f.objects.has(checkpointKey(seq - 1)), "prior local transcript must already be durable");
    return structuredClone(f.results[seq]);
  };
  assert.deepEqual(await transcribeChunkedAudio(job, f.manifest, f.deps), {
    segments: [
      { id: "c0:s1", startMs: 0, endMs: 1.0625, text: "Chunk 0.", speaker: null },
      { id: "c1:s1", startMs: 1.0625, endMs: 2.0625, text: "Chunk 1.", speaker: "c1:speaker" },
      { id: "c1:s2", startMs: 2.0625, endMs: 2.0625, text: "Boundary.", speaker: "c1:speaker" },
    ],
  });
  assert.deepEqual(f.calls, f.audio.map(bytes => ({ bytes, contentType: "audio/wav" })));
  assert.deepEqual(puts(f.events), [0, 1].map(seq => `put:${checkpointKey(seq)}`));
  for (let seq = 0; seq < 2; seq++) {
    const stored = f.objects.get(checkpointKey(seq))!;
    assert.equal(stored.contentType, "application/json");
    assert.deepEqual(JSON.parse(new TextDecoder().decode(stored.bytes)), f.envelope(seq));
    if (seq === 0) assert.ok(f.events.indexOf(`put:${checkpointKey(0)}`) < f.events.indexOf(`get:${audioChunkKey(job, 1)}`));
  }
  assert.ok(f.state.renews > 0, "chunk work must renew its lease");
});

test("validates both job and complete manifest before storage, provider or renewal side effects", async () => {
  for (const kind of ["job", "manifest"]) {
    const f = fixture();
    const inputJob = kind === "job" ? { ...job, meetingId: "../other" } : job;
    if (kind === "manifest") f.manifest.chunks[1].startSample++;
    await assert.rejects(transcribeChunkedAudio(inputJob, f.manifest, f.deps), kind === "job" ? /job/i : /manifest/i);
    assert.deepEqual(f.events, []); assert.deepEqual(f.calls, []);
  }
});

test("rejects missing, mislabeled, mis-sized, corrupt-header and wrong-digest WAVs before inference", async () => {
  const variants: Array<[string, (f: ReturnType<typeof fixture>) => void]> = [
    ["missing", f => { f.objects.delete(audioChunkKey(job, 0)); }],
    ["type", f => { f.objects.get(audioChunkKey(job, 0))!.contentType = "application/octet-stream"; }],
    ["declared length", f => { f.objects.get(audioChunkKey(job, 0))!.size = f.audio[0].length + 2; }],
    ["actual length", f => { const entry = f.objects.get(audioChunkKey(job, 0))!; entry.size = entry.bytes.length; entry.bytes = entry.bytes.slice(0, -2); }],
    ["oversized declaration", f => { f.objects.get(audioChunkKey(job, 0))!.size = 20_971_521; }],
    ["checksum", f => { f.audio[0][44] ^= 1; }],
    ...[0, 4, 8, 12, 16, 20, 22, 24, 28, 32, 34, 36, 40].map(offset => [
      `header byte ${offset}`, (f: ReturnType<typeof fixture>) => {
        f.audio[0][offset] ^= 1;
        f.manifest.chunks[0].sha256 = sha256(f.audio[0]);
      },
    ] as [string, (f: ReturnType<typeof fixture>) => void]),
  ];
  for (const [label, change] of variants) {
    const f = fixture(); change(f);
    await assert.rejects(transcribeChunkedAudio(job, f.manifest, f.deps), /audio|wav|chunk|checksum|sha256|digest|size/i, label);
    assert.equal(f.calls.length, 0, label); assert.deepEqual(puts(f.events), [], label);
    assert.ok(!f.events.includes(`get:${audioChunkKey(job, 1)}`), label);
    if (["type", "declared length", "oversized declaration"].includes(label)) {
      assert.ok(!f.events.includes(`read:${audioChunkKey(job, 0)}`), "reject metadata before allocating the body");
    }
  }
});

test("rejects invalid checkpoint envelopes, bindings, local timing and bounded JSON without overwrite", async () => {
  const variants: Array<[string, (f: ReturnType<typeof fixture>) => void]> = [
    ...["version", "manifestSha256", "seq", "chunkSha256", "transcript"].map(field => [
      `missing ${field}`, (f: ReturnType<typeof fixture>) => { const value: Record<string, unknown> = f.envelope(0); delete value[field]; f.seedCheckpoint(0, value); },
    ] as [string, (f: ReturnType<typeof fixture>) => void]),
    ["version", f => { f.seedCheckpoint(0, { ...f.envelope(0), version: 2 }); }],
    ["manifest digest", f => { f.seedCheckpoint(0, { ...f.envelope(0), manifestSha256: "0".repeat(64) }); }],
    ["chunk digest", f => { f.seedCheckpoint(0, { ...f.envelope(0), chunkSha256: "0".repeat(64) }); }],
    ["sequence", f => { f.seedCheckpoint(0, { ...f.envelope(0), seq: 1 }); }],
    ["extra key", f => { f.seedCheckpoint(0, { ...f.envelope(0), url: "untrusted" }); }],
    ["empty transcript", f => { f.seedCheckpoint(0, f.envelope(0, { segments: [] })); }],
    ["past duration", f => { const value = local(); value.segments[0].endMs = Math.ceil(17 / 16) + 1; f.seedCheckpoint(0, f.envelope(0, value)); }],
    ["invalid JSON", f => { f.objects.set(checkpointKey(0), { bytes: new TextEncoder().encode("{"), contentType: "application/json" }); }],
    ["content type", f => { f.seedCheckpoint(0); f.objects.get(checkpointKey(0))!.contentType = "text/plain"; }],
    ["declared oversize", f => { f.seedCheckpoint(0); f.objects.get(checkpointKey(0))!.size = LIMIT + 1; }],
    ["actual oversize", f => { f.objects.set(checkpointKey(0), { size: 10, bytes: new Uint8Array(LIMIT + 1).fill(32), contentType: "application/json" }); }],
  ];
  for (const [label, change] of variants) {
    const f = fixture(); change(f);
    const original = Uint8Array.from(f.objects.get(checkpointKey(0))!.bytes);
    await assert.rejects(transcribeChunkedAudio(job, f.manifest, f.deps), /checkpoint|artifact|transcript|json|size|bound|duration|chunk/i, label);
    assert.equal(f.calls.length, 0, label); assert.deepEqual(puts(f.events), [], label);
    assert.deepEqual(f.objects.get(checkpointKey(0))!.bytes, original, label);
    if (label === "declared oversize") assert.ok(!f.events.includes(`read:${checkpointKey(0)}`));
  }
});

test("recovers immutable orphan checkpoints using canonical validated manifest order without another provider charge", async () => {
  const f = fixture();
  for (let seq = 0; seq < 2; seq++) f.seedCheckpoint(seq);
  const m = f.manifest;
  const reordered: AudioManifestV1 = {
    chunks: m.chunks.map(c => ({ sha256: c.sha256, wavBytes: c.wavBytes, sampleCount: c.sampleCount, startSample: c.startSample, seq: c.seq })),
    totalSamples: m.totalSamples, format: { channels: 1, sampleRate: 16_000, encoding: "pcm_s16le" }, runId: m.runId, version: 1,
  };
  assert.notEqual(sha256(json(reordered)), sha256(json(m)), "fixture must distinguish supplied and canonical JSON order");
  assert.deepEqual(await transcribeChunkedAudio(job, reordered, f.deps), normalized(f.results, m));
  assert.equal(f.calls.length, 0); assert.deepEqual(puts(f.events), []);
});

test("retry reuses the checkpoint orphan left by a failed immutable publication before processing later chunks", async () => {
  const f = fixture(); f.state.failPublish = checkpointKey(0);
  await assert.rejects(transcribeChunkedAudio(job, f.manifest, f.deps), /Injected checkpoint publication failure/);
  assert.equal(f.calls.length, 1); assert.ok(f.objects.has(checkpointKey(0)));
  assert.ok(!f.events.includes(`get:${audioChunkKey(job, 1)}`));
  const first = Uint8Array.from(f.objects.get(checkpointKey(0))!.bytes);
  f.calls.length = 0; f.events.length = 0;
  f.state.provider = async () => structuredClone(f.results[1]);
  assert.deepEqual(await transcribeChunkedAudio(job, f.manifest, f.deps), normalized(f.results, f.manifest));
  assert.deepEqual(f.calls, [{ bytes: f.audio[1], contentType: "audio/wav" }]);
  assert.deepEqual(puts(f.events), [`put:${checkpointKey(1)}`]);
  assert.deepEqual(f.objects.get(checkpointKey(0))!.bytes, first);
});

test("lost fences before work and after storage or provider awaits return null with no later side effects", async () => {
  for (const point of ["initial", "checkpoint get", "checkpoint read", "audio get", "audio read", "provider", "checkpoint put"]) {
    const f = fixture();
    const target = ({
      "checkpoint get": `get:${checkpointKey(0)}`, "checkpoint read": `read:${checkpointKey(0)}`,
      "audio get": `get:${audioChunkKey(job, 0)}`, "audio read": `read:${audioChunkKey(job, 0)}`,
      provider: "provider:0", "checkpoint put": `put:${checkpointKey(0)}`,
    } as Record<string, string>)[point];
    if (point === "initial") f.state.current = false;
    if (point === "checkpoint read") f.seedCheckpoint(0);
    f.state.hook = async event => { if (event === target) f.state.current = false; };
    assert.equal(await transcribeChunkedAudio(job, f.manifest, f.deps), null, point);
    if (point === "initial") assert.deepEqual(f.events, []);
    else {
      const index = f.events.indexOf(target);
      assert.ok(index >= 0, `must exercise ${point}`);
      assert.deepEqual(f.events.slice(index + 1), [], `no storage, provider or renewal after ${point}`);
    }
    assert.equal(f.calls.length, ["provider", "checkpoint put"].includes(point) ? 1 : 0, point);
    if (point !== "checkpoint put") assert.deepEqual(puts(f.events), [], point);
  }
  const f = fixture();
  let entered!: () => void; let finish!: (value: Transcript) => void;
  const inFlight = new Promise<void>(resolve => { entered = resolve; });
  f.state.provider = async () => { entered(); return new Promise<Transcript>(resolve => { finish = resolve; }); };
  const pending = transcribeChunkedAudio(job, f.manifest, f.deps);
  await Promise.race([inFlight, pending.then(() => assert.fail("provider was not invoked"))]);
  f.state.current = false; finish(local());
  assert.equal(await pending, null);
  assert.equal(f.calls.length, 1); assert.deepEqual(puts(f.events), []);
  assert.ok(!f.events.includes(`get:${audioChunkKey(job, 1)}`));
});

test("failed renewal returns null even if isCurrent remains true and prevents later providers or writes", async () => {
  const f = fixture();
  f.state.renew = async () => false;
  assert.equal(await transcribeChunkedAudio(job, f.manifest, f.deps), null);
  const index = f.events.indexOf("renew");
  assert.ok(index >= 0, "must attempt lease renewal");
  assert.deepEqual(f.events.slice(index + 1), []);
  assert.ok(f.calls.length <= 1, "must not advance to a second chunk");
  assert.ok(f.state.current, "renewal failure must independently lose the fence");
});

test("validates provider local schema and duration before writing a checkpoint or advancing", async () => {
  const variants: Array<[string, (value: Transcript) => void]> = [
    ["empty", value => { value.segments = []; }],
    ["duplicate IDs", value => { value.segments.push({ ...value.segments[0] }); }],
    ["empty text", value => { value.segments[0].text = " "; }],
    ["empty speaker", value => { value.segments[0].speaker = ""; }],
    ["negative", value => { value.segments[0].startMs = -1; }],
    ["reversed", value => { value.segments[0].startMs = 1; value.segments[0].endMs = 0; }],
    ["nonfinite", value => { value.segments[0].endMs = Infinity; }],
    ["past duration", value => { value.segments[0].endMs = Math.ceil(17 / 16) + 1; }],
  ];
  for (const [label, change] of variants) {
    const f = fixture(); change(f.results[0]);
    await assert.rejects(transcribeChunkedAudio(job, f.manifest, f.deps), /transcript|timestamp|duration|segment|range|chunk/i, label);
    assert.equal(f.calls.length, 1, label); assert.deepEqual(puts(f.events), [], label);
    assert.ok(!f.events.includes(`get:${audioChunkKey(job, 1)}`), label);
  }
});

test("assembled normalized JSON accepts exactly 2 MiB and rejects UTF-8 overflow without truncation", async () => {
  for (const overflow of [false, true]) {
    const f = fixture();
    const baseline = json(normalized(f.results, f.manifest)).length;
    const extra = LIMIT - baseline;
    f.results[0].segments[0].text += "a".repeat(Math.floor(extra / 2));
    f.results[1].segments[0].text += "a".repeat(extra - Math.floor(extra / 2));
    if (overflow) f.results[1].segments[0].text += "會";
    const expected = normalized(f.results, f.manifest);
    assert.equal(json(expected).length, LIMIT + (overflow ? 3 : 0));
    for (let seq = 0; seq < 2; seq++) assert.ok(json(f.envelope(seq)).length < LIMIT, "each local checkpoint remains bounded");
    if (overflow) await assert.rejects(transcribeChunkedAudio(job, f.manifest, f.deps), /size|large|limit|bound|2\s*mi?b|2097152/i);
    else assert.deepEqual(await transcribeChunkedAudio(job, f.manifest, f.deps), expected);
  }
});
