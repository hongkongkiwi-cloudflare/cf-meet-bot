import { audioChunkKey, validateAudioManifest } from "./audio-manifest.ts";
import type { AudioManifestV1 } from "./audio-manifest.ts";
import type { MeetingJob, PrivateStorage, Transcript } from "./contracts.ts";
import { objectPrefix, validateTranscript } from "./validation.ts";

const MAX_JSON_BYTES = 2 * 1024 * 1024;
const MAX_WAV_BYTES = 20 * 1024 * 1024;
const encoder = new TextEncoder();

async function sha256(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", Uint8Array.from(bytes));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

function validateLocalTranscript(value: unknown, sampleCount: number): asserts value is Transcript {
  validateTranscript(value);
  // Provider timestamps are rounded to whole milliseconds; a chunk whose sample count is not a
  // multiple of 16 can legitimately round up by less than 1 ms past the exact sample boundary.
  if (value.segments.some(segment => segment.endMs > Math.ceil(sampleCount / 16))) {
    throw new Error("Invalid chunk transcript duration");
  }
}

function validateWav(bytes: Uint8Array): void {
  if (bytes.byteLength <= 44 || bytes.byteLength > MAX_WAV_BYTES || (bytes.byteLength - 44) % 2 !== 0) {
    throw new Error("Invalid chunk WAV size");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const text = (offset: number, value: string) => encoder.encode(value).every((byte, i) => bytes[offset + i] === byte);
  if (!text(0, "RIFF") || !text(8, "WAVEfmt ") || !text(36, "data") ||
      view.getUint32(4, true) !== bytes.byteLength - 8 || view.getUint32(16, true) !== 16 ||
      view.getUint16(20, true) !== 1 || view.getUint16(22, true) !== 1 || view.getUint32(24, true) !== 16000 ||
      view.getUint32(28, true) !== 32000 || view.getUint16(32, true) !== 2 || view.getUint16(34, true) !== 16 ||
      view.getUint32(40, true) !== bytes.byteLength - 44) throw new Error("Invalid chunk WAV header");
}

function parseCheckpoint(bytes: Uint8Array, manifestSha256: string, chunk: AudioManifestV1["chunks"][number]): Transcript {
  let value: unknown;
  try { value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { throw new Error("Invalid checkpoint JSON"); }
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Invalid checkpoint envelope");
  const envelope = value as Record<string, unknown>;
  const keys = ["version", "manifestSha256", "seq", "chunkSha256", "transcript"];
  if (Object.keys(envelope).length !== keys.length || !keys.every(key => Object.hasOwn(envelope, key)) ||
      envelope.version !== 1 || envelope.manifestSha256 !== manifestSha256 || envelope.seq !== chunk.seq ||
      envelope.chunkSha256 !== chunk.sha256) throw new Error("Invalid checkpoint envelope");
  validateLocalTranscript(envelope.transcript, chunk.sampleCount);
  return envelope.transcript;
}

export async function transcribeChunkedAudio(
  job: MeetingJob,
  manifest: AudioManifestV1,
  deps: {
    storage: PrivateStorage;
    transcriber: { transcribe(audio: { bytes: Uint8Array; contentType: string }): Promise<Transcript> };
    isCurrent(): Promise<boolean>;
    renew(): Promise<boolean>;
  },
): Promise<Transcript | null> {
  const prefix = objectPrefix(job);
  const validated = validateAudioManifest(manifest);
  if (!await deps.isCurrent()) return null;
  const manifestSha256 = await sha256(encoder.encode(JSON.stringify(validated)));
  if (!await deps.isCurrent()) return null;
  const segments: Transcript["segments"] = [];
  for (const chunk of validated.chunks) {
    if (!await deps.renew()) return null;
    if (!await deps.isCurrent()) return null;
    const key = `${prefix}transcription/chunks/${chunk.seq}.json`;
    const checkpoint = await deps.storage.get(key);
    if (!await deps.isCurrent()) return null;
    let transcript: Transcript;
    if (checkpoint) {
      if (checkpoint.contentType !== "application/json" || !Number.isSafeInteger(checkpoint.size) ||
          checkpoint.size < 1 || checkpoint.size > MAX_JSON_BYTES) throw new Error("Invalid checkpoint size or type");
      const bytes = new Uint8Array(await checkpoint.arrayBuffer());
      if (!await deps.isCurrent()) return null;
      if (bytes.byteLength !== checkpoint.size || bytes.byteLength > MAX_JSON_BYTES) throw new Error("Invalid checkpoint size");
      transcript = parseCheckpoint(bytes, manifestSha256, chunk);
    } else {
      const audio = await deps.storage.get(audioChunkKey(job, chunk.seq));
      if (!await deps.isCurrent()) return null;
      if (!audio || audio.contentType !== "audio/wav" || audio.size !== chunk.wavBytes || audio.size > MAX_WAV_BYTES) {
        throw new Error("Invalid chunk audio size or type");
      }
      const bytes = new Uint8Array(await audio.arrayBuffer());
      if (!await deps.isCurrent()) return null;
      if (bytes.byteLength !== chunk.wavBytes) throw new Error("Invalid chunk audio size");
      validateWav(bytes);
      const digest = await sha256(bytes);
      if (!await deps.isCurrent()) return null;
      if (digest !== chunk.sha256) throw new Error("Invalid chunk audio checksum");
      transcript = await deps.transcriber.transcribe({ bytes, contentType: "audio/wav" });
      if (!await deps.isCurrent()) return null;
      validateLocalTranscript(transcript, chunk.sampleCount);
      const body = encoder.encode(JSON.stringify({ version: 1, manifestSha256, seq: chunk.seq, chunkSha256: chunk.sha256, transcript }));
      if (body.byteLength > MAX_JSON_BYTES) throw new Error("Checkpoint size exceeds limit");
      await deps.storage.put(key, { body, contentType: "application/json" });
      if (!await deps.isCurrent()) return null;
    }
    for (const segment of transcript.segments) {
      segments.push({
        id: `c${chunk.seq}:${segment.id}`,
        startMs: segment.startMs + chunk.startSample / 16,
        endMs: segment.endMs + chunk.startSample / 16,
        text: segment.text,
        speaker: segment.speaker === null ? null : `c${chunk.seq}:${segment.speaker}`,
      });
    }
    if (encoder.encode(JSON.stringify({ segments })).byteLength > MAX_JSON_BYTES) throw new Error("Transcript size exceeds limit");
  }
  return { segments };
}
