import assert from "node:assert/strict";
import test from "node:test";
import { audioChunkKey, validateAudioManifest } from "../src/audio-manifest.ts";
import type { AudioManifestV1 } from "../src/audio-manifest.ts";
import type { MeetingJob } from "../src/contracts.ts";

const RUN = "123e4567-e89b-42d3-a456-426614174000";
const MAX_WAV_BYTES = 20_971_520;
const MAX_CHUNK_SAMPLES = (MAX_WAV_BYTES - 44) / 2;
const MAX_TOTAL_SAMPLES = 172_800_000;
const job: MeetingJob = { organizationId: "Org_1-a", meetingId: "Meet_2-b", generation: 3 };

function manifest(sampleCounts = [16_000, 8_000]): AudioManifestV1 {
  let startSample = 0;
  const chunks = sampleCounts.map((sampleCount, seq) => {
    const chunk = { seq, startSample, sampleCount, wavBytes: 44 + 2 * sampleCount, sha256: "ab".repeat(32) };
    startSample += sampleCount;
    return chunk;
  });
  return {
    version: 1, runId: RUN, format: { encoding: "pcm_s16le", sampleRate: 16_000, channels: 1 },
    totalSamples: startSample, chunks,
  };
}

function levels(value: AudioManifestV1): object[] {
  return [value, value.format, value.chunks[0]];
}

function rejects(value: unknown, label: string): void {
  assert.throws(() => validateAudioManifest(value), label);
}

test("validates contiguous audio and returns a detached copy without mutating frozen input", () => {
  const input = manifest();
  const before = structuredClone(input);
  Object.freeze(input.format);
  for (const chunk of input.chunks) Object.freeze(chunk);
  Object.freeze(input.chunks); Object.freeze(input);
  const result = validateAudioManifest(input);
  assert.deepEqual(result, before);
  assert.deepEqual(input, before);
  assert.notStrictEqual(result, input);
  assert.notStrictEqual(result.format, input.format);
  assert.notStrictEqual(result.chunks, input.chunks);
  for (let seq = 0; seq < input.chunks.length; seq++) assert.notStrictEqual(result.chunks[seq], input.chunks[seq]);
});

test("accepts inclusive sample, chunk-count and WAV-size boundaries", () => {
  for (const input of [manifest([1]), manifest([MAX_CHUNK_SAMPLES]), manifest(Array(18).fill(9_600_000))]) {
    assert.deepEqual(validateAudioManifest(input), input);
    assert.ok(new TextEncoder().encode(JSON.stringify(input)).byteLength <= 65_536);
  }
  const input = manifest([1]);
  input.runId = "01954c08-2a00-7000-8000-000000000001";
  assert.deepEqual(validateAudioManifest(input), input);
});

test("rejects non-records, missing fields, unknown fields and supplied keys or URLs at every object level", () => {
  for (const input of [undefined, null, true, 1, [], JSON.stringify(manifest())]) rejects(input, "manifest must be an object");
  for (let level = 0; level < 3; level++) {
    for (const field of Object.keys(levels(manifest())[level])) {
      const input = manifest();
      delete (levels(input)[level] as Record<string, unknown>)[field];
      rejects(input, `missing field at level ${level}: ${field}`);
    }
    for (const field of ["unexpected", "objectKey", "url"]) {
      const input = manifest();
      Object.assign(levels(input)[level], { [field]: "https://attacker.example/audio.wav" });
      rejects(input, `unknown field at level ${level}: ${field}`);
    }
  }
  for (const format of [null, [], "pcm_s16le"]) rejects({ ...manifest(), format }, "format must be an object");
  for (const chunks of [null, {}, "chunks", [null], [[]], ["chunk"]]) rejects({ ...manifest(), chunks }, "chunks must contain objects");
  const oversized = { ...manifest(), url: "會".repeat(22_000) };
  assert.ok(new TextEncoder().encode(JSON.stringify(oversized)).byteLength > 65_536);
  rejects(oversized, "oversized serialized input");
});

test("requires version 1, a canonical nonnil UUID and the fixed PCM format without coercion", () => {
  for (const version of [undefined, null, true, "1", 0, 2, NaN, Infinity]) rejects({ ...manifest(), version }, "version");
  for (const runId of [
    null, 1, "", "00000000-0000-0000-0000-000000000000", RUN.toUpperCase(), RUN.replaceAll("-", ""),
    ` ${RUN}`, `${RUN}\n`, `${RUN}/audio`, "not-a-uuid",
    "123e4567-e89b-02d3-a456-426614174000", "123e4567-e89b-42d3-7456-426614174000",
  ]) rejects({ ...manifest(), runId }, "runId");
  for (const change of [
    { encoding: "PCM_S16LE" }, { encoding: "pcm_f32le" }, { encoding: null },
    { sampleRate: 48_000 }, { sampleRate: "16000" }, { sampleRate: NaN },
    { channels: 2 }, { channels: "1" }, { channels: true },
  ]) rejects({ ...manifest(), format: { ...manifest().format, ...change } }, `format ${JSON.stringify(change)}`);
});

test("rejects coerced, fractional, nonfinite and unsafe sample or chunk numbers without mutating input", () => {
  for (const field of ["totalSamples", "seq", "startSample", "sampleCount", "wavBytes"]) {
    for (const bad of [undefined, null, true, "1", 1.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      const input = manifest();
      Object.assign(field === "totalSamples" ? input : input.chunks[0], { [field]: bad });
      const before = structuredClone(input);
      rejects(input, `${field}: ${String(bad)}`);
      assert.deepEqual(input, before);
    }
  }
});

test("rejects empty or excessive chunks, duration overflow and incorrect or oversized WAV lengths", () => {
  rejects({ ...manifest(), chunks: [] }, "at least one chunk");
  rejects(manifest(Array(19).fill(1)), "at most eighteen chunks");
  for (const totalSamples of [-1, 0]) rejects({ ...manifest(), totalSamples }, "positive duration");
  const tooLong = manifest(Array(18).fill(9_600_000));
  tooLong.chunks[17].sampleCount++;
  tooLong.chunks[17].wavBytes += 2;
  tooLong.totalSamples++;
  assert.equal(tooLong.totalSamples, MAX_TOTAL_SAMPLES + 1);
  rejects(tooLong, "three-hour duration limit");
  for (const sampleCount of [-1, 0, MAX_CHUNK_SAMPLES + 1]) rejects(manifest([sampleCount]), "positive bounded sample count");
  for (const wavBytes of [-1, 0, 44, 45, 47, 48]) {
    const input = manifest([1]); input.chunks[0].wavBytes = wavBytes;
    rejects(input, `WAV header plus two bytes per sample: ${wavBytes}`);
  }
});

test("rejects gaps, overlaps, duplicate or reordered sequences and mismatched total samples", () => {
  const changes: Array<[string, (value: AudioManifestV1) => void]> = [
    ["first sequence is not zero", (v) => { v.chunks[0].seq = 1; }],
    ["negative sequence", (v) => { v.chunks[0].seq = -1; }],
    ["duplicate sequence", (v) => { v.chunks[1].seq = 0; }],
    ["sequence gap", (v) => { v.chunks[1].seq = 2; }],
    ["sequence outside range", (v) => { v.chunks[1].seq = 18; }],
    ["reordered chunks", (v) => { v.chunks.reverse(); }],
    ["nonzero first offset", (v) => { v.chunks[0].startSample = 1; }],
    ["negative offset", (v) => { v.chunks[0].startSample = -1; }],
    ["sample gap", (v) => { v.chunks[1].startSample++; }],
    ["sample overlap", (v) => { v.chunks[1].startSample--; }],
    ["total exceeds sum", (v) => { v.totalSamples++; }],
    ["total below sum", (v) => { v.totalSamples--; }],
  ];
  for (const [label, change] of changes) {
    const input = manifest(); change(input);
    rejects(input, label);
  }
});

test("requires exactly 64 lowercase hexadecimal checksum characters", () => {
  for (const sha256 of [undefined, null, 1, "", "a".repeat(63), "a".repeat(65), "A".repeat(64), "g".repeat(64), `${"a".repeat(64)}\n`]) {
    const input = manifest(); Object.assign(input.chunks[0], { sha256 });
    rejects(input, `checksum: ${String(sha256)}`);
  }
});

test("derives unpadded private chunk keys for safe identities without mutating frozen jobs", () => {
  const input = Object.freeze({ ...job });
  for (const seq of [0, 9, 10, 17]) {
    assert.equal(audioChunkKey(input, seq), `organizations/Org_1-a/meetings/Meet_2-b/generations/3/audio/chunks/${seq}.wav`);
  }
  assert.deepEqual(input, job);
  assert.equal(audioChunkKey({ organizationId: "a", meetingId: "0", generation: 1 }, 0), "organizations/a/meetings/0/generations/1/audio/chunks/0.wav");
  const id = "a".repeat(128);
  assert.equal(audioChunkKey({ organizationId: id, meetingId: id, generation: Number.MAX_SAFE_INTEGER }, 17),
    `organizations/${id}/meetings/${id}/generations/9007199254740991/audio/chunks/17.wav`);
});

test("chunk keys reject malicious identities and invalid generation or sequence numbers", () => {
  for (const field of ["organizationId", "meetingId"]) {
    for (const bad of [
      undefined, null, 1, "", ".", "..", "../other", "a/b", "a\\b", "%2fother", "a?x=1", "a#x", "a\n", "a\0",
      " leading", "trailing ", "-a", "_a", "é", "a".repeat(129),
    ]) assert.throws(() => audioChunkKey({ ...job, [field]: bad } as MeetingJob, 0), `${field}: ${String(bad)}`);
  }
  for (const invalid of [undefined, null, [], {}]) {
    assert.throws(() => audioChunkKey(invalid as unknown as MeetingJob, 0), "invalid job shape");
  }
  for (const generation of [undefined, null, true, "1", -1, 0, 1.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => audioChunkKey({ ...job, generation } as MeetingJob, 0), `generation: ${String(generation)}`);
  }
  for (const seq of [undefined, null, true, "0", -1, 18, 1.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => audioChunkKey(job, seq as number), `sequence: ${String(seq)}`);
  }
});
