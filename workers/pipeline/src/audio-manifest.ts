import type { MeetingJob } from "./contracts.ts";
import { objectPrefix } from "./validation.ts";

export interface AudioManifestV1 {
  version: 1;
  runId: string;
  format: { encoding: "pcm_s16le"; sampleRate: 16000; channels: 1 };
  totalSamples: number;
  chunks: Array<{
    seq: number;
    startSample: number;
    sampleCount: number;
    wavBytes: number;
    sha256: string;
  }>;
}

// WAV chunks are a 44-byte header plus two bytes per sample, capped at 20 MiB;
// a manifest spans at most three hours of 16 kHz mono in eighteen chunks.
const WAV_HEADER_BYTES = 44;
const MAX_WAV_BYTES = 20_971_520;
const MAX_CHUNK_SAMPLES = (MAX_WAV_BYTES - WAV_HEADER_BYTES) / 2;
const MAX_TOTAL_SAMPLES = 172_800_000;
const MAX_CHUNKS = 18;
const MAX_SERIALIZED_BYTES = 65_536;
// Canonical lowercase nonnil UUID: RFC 9562 versions 1-8, variant 8/9/a/b.
const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const LOWERCASE_SHA256 = /^[0-9a-f]{64}$/;
const CANONICAL_FORMAT = { encoding: "pcm_s16le", sampleRate: 16000, channels: 1 } as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function safeInteger(field: string, value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new Error(`Invalid audio manifest: ${field} must be a safe integer`);
  }
  return value;
}

function requireExactKeys(value: Record<string, unknown>, level: number, keys: string[]): void {
  for (const key of keys) {
    if (!Object.hasOwn(value, key)) throw new Error(`Invalid audio manifest: missing field at level ${level}`);
  }
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) throw new Error(`Invalid audio manifest: unknown field at level ${level}`);
  }
}

function validateFormat(value: unknown): AudioManifestV1["format"] {
  if (!isRecord(value)) throw new Error("Invalid audio manifest: format must be an object");
  requireExactKeys(value, 1, Object.keys(CANONICAL_FORMAT));
  for (const [key, expected] of Object.entries(CANONICAL_FORMAT)) {
    if (value[key] !== expected) throw new Error("Invalid audio manifest: format must be pcm_s16le mono at 16 kHz");
  }
  return { ...CANONICAL_FORMAT };
}

export function validateAudioManifest(value: unknown): AudioManifestV1 {
  if (!isRecord(value)) throw new Error("Invalid audio manifest: expected a JSON object");
  if (new TextEncoder().encode(JSON.stringify(value)).byteLength > MAX_SERIALIZED_BYTES) {
    throw new Error(`Invalid audio manifest: serialized JSON exceeds ${MAX_SERIALIZED_BYTES} UTF-8 bytes`);
  }
  requireExactKeys(value, 0, ["version", "runId", "format", "totalSamples", "chunks"]);
  if (value.version !== 1) throw new Error("Invalid audio manifest: version must be exactly 1");
  const runId = value.runId;
  if (typeof runId !== "string" || !CANONICAL_UUID.test(runId)) {
    throw new Error("Invalid audio manifest: runId must be a canonical nonnil UUID");
  }
  const totalSamples = safeInteger("totalSamples", value.totalSamples);
  const format = validateFormat(value.format);
  const chunks = value.chunks;
  if (!Array.isArray(chunks) || !chunks.every(isRecord)) {
    throw new Error("Invalid audio manifest: chunks must be an array of objects");
  }
  if (chunks.length < 1) throw new Error("Invalid audio manifest: at least one chunk is required");
  if (chunks.length > MAX_CHUNKS) throw new Error("Invalid audio manifest: at most eighteen chunks are allowed");
  const validated: AudioManifestV1["chunks"] = [];
  let end = 0;
  for (let seq = 0; seq < chunks.length; seq++) {
    const chunk = chunks[seq] as Record<string, unknown>;
    requireExactKeys(chunk, 2, ["seq", "startSample", "sampleCount", "wavBytes", "sha256"]);
    const chunkSeq = safeInteger("chunk seq", chunk.seq);
    if (chunkSeq !== seq) throw new Error("Invalid audio manifest: chunk sequences must run contiguously from zero");
    const startSample = safeInteger("chunk startSample", chunk.startSample);
    if (startSample !== end) {
      throw new Error("Invalid audio manifest: chunk startSample must continue the previous chunk");
    }
    const sampleCount = safeInteger("chunk sampleCount", chunk.sampleCount);
    if (sampleCount < 1 || sampleCount > MAX_CHUNK_SAMPLES) {
      throw new Error("Invalid audio manifest: chunk sampleCount must be within the per-chunk maximum");
    }
    const wavBytes = safeInteger("chunk wavBytes", chunk.wavBytes);
    if (wavBytes !== WAV_HEADER_BYTES + 2 * sampleCount) {
      throw new Error("Invalid audio manifest: chunk wavBytes must equal the WAV header plus two bytes per sample");
    }
    const sha256 = chunk.sha256;
    if (typeof sha256 !== "string" || !LOWERCASE_SHA256.test(sha256)) {
      throw new Error("Invalid audio manifest: chunk checksum must be 64 lowercase hex characters");
    }
    validated.push({ seq: chunkSeq, startSample, sampleCount, wavBytes, sha256 });
    end = startSample + sampleCount;
  }
  if (totalSamples > MAX_TOTAL_SAMPLES) {
    throw new Error("Invalid audio manifest: totalSamples exceeds the three-hour duration limit");
  }
  if (totalSamples !== end) {
    throw new Error("Invalid audio manifest: totalSamples must equal the chunk sample sum");
  }
  return { version: 1, runId, format, totalSamples, chunks: validated };
}

export function audioChunkKey(job: MeetingJob, seq: number): string {
  if (!Number.isSafeInteger(seq) || seq < 0 || seq > MAX_CHUNKS - 1) {
    throw new Error("Invalid audio chunk key: sequence must be an integer from 0 to 17");
  }
  return `${objectPrefix(job)}audio/chunks/${seq}.wav`;
}
