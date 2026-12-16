import { DEFAULT_MAX_AUDIO_BYTES } from "./contracts.ts";
import type { MeetingJob, PipelineDependencies, ProcessResult, StoredObject, Transcript } from "./contracts.ts";
import { objectPrefix, validateJob, validateSummary, validateTranscript } from "./validation.ts";
import { validateAudioManifest } from "./audio-manifest.ts";
import { transcribeChunkedAudio } from "./chunk-processing.ts";
import { QuotaExceededError } from "./quota.ts";
import type { InferenceQuota } from "./quota.ts";

// Legacy audio is normally 16 kHz mono 16-bit PCM WAV. Parse the header when possible;
// otherwise conservatively bill the full size at that format's byte rate.
function transcriptionSeconds(bytes: Uint8Array): number {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const text = (offset: number, value: string) => {
    if (offset + value.length > bytes.byteLength) return false;
    return Array.from(value).every((char, index) => bytes[offset + index] === char.charCodeAt(0));
  };
  let byteRate = 0;
  let dataBytes = 0;
  if (bytes.byteLength >= 12 && text(0, "RIFF") && text(8, "WAVE")) {
    let offset = 12;
    while (offset + 8 <= bytes.byteLength) {
      const size = view.getUint32(offset + 4, true);
      const end = offset + 8 + size;
      if (text(offset, "fmt ") && size >= 16 && offset + 8 + 16 <= bytes.byteLength) {
        const format = view.getUint16(offset + 8, true);
        const channels = view.getUint16(offset + 10, true);
        const sampleRate = view.getUint32(offset + 12, true);
        const bits = view.getUint16(offset + 22, true);
        const rate = view.getUint32(offset + 16, true);
        if (format === 1 && channels >= 1 && channels <= 8 && sampleRate >= 8000 && sampleRate <= 192000 && [8, 16, 24, 32].includes(bits) && rate >= sampleRate * channels) byteRate = rate;
      } else if (text(offset, "data")) {
        dataBytes = Math.min(size, bytes.byteLength - offset - 8);
        break;
      }
      if (end <= offset || end > bytes.byteLength) break;
      offset = end + (size % 2);
    }
  }
  const seconds = byteRate > 0 && dataBytes > 0 ? Math.ceil(dataBytes / byteRate) : Math.ceil(bytes.byteLength / 32000);
  return Math.max(1, seconds);
}

async function readArtifact(stored: StoredObject): Promise<unknown> {
  if (!Number.isSafeInteger(stored.size) || stored.size <= 0 || stored.size > 2 * 1024 * 1024 || !stored.contentType.startsWith("application/json")) throw new Error("Persisted artifact missing or oversized");
  const bytes = await stored.arrayBuffer();
  if (bytes.byteLength === 0 || bytes.byteLength > 2 * 1024 * 1024) throw new Error("Persisted artifact oversized");
  return JSON.parse(new TextDecoder().decode(bytes));
}

export async function processMeeting(job: MeetingJob, deps: PipelineDependencies): Promise<ProcessResult> {
  validateJob(job);
  const prefix = objectPrefix(job);
  const transcriptKey = `${prefix}transcript.json`;
  const summaryKey = `${prefix}summary.json`;
  const record = await deps.repository.claim(job);
  if (!record) return { status: "skipped", reason: "busy" };
  let failed = false;
  const stale = (): ProcessResult => ({ status: "skipped", reason: "stale" });
  const current = () => deps.repository.isCurrent(job, record.claimId);
  const reserve = async (kind: "transcription_seconds" | "summary_requests", units: number): Promise<void> => {
    if (deps.quota && !await deps.quota.reserve(job, kind, units)) throw new QuotaExceededError();
  };
  const settle = async (kind: "transcription_seconds" | "summary_requests", outcome: "succeeded" | "unknown"): Promise<void> => {
    if (deps.quota) await deps.quota.settle(job, kind, outcome);
  };
  try {
    if (record.organizationId !== job.organizationId || record.meetingId !== job.meetingId ||
        record.generation !== job.generation || record.tombstoned ||
        (record.audioKey !== `${prefix}audio` && record.audioKey !== `${prefix}audio/manifest.json`) ||
        (record.transcriptKey !== null && record.transcriptKey !== transcriptKey) || !await current()) return stale();
    if (record.state === "ready") return { status: "skipped", reason: "complete" };
    let transcript: Transcript;
    const orphanTranscript = deps.recoverArtifacts && !record.transcriptKey ? await deps.storage.get(transcriptKey) : null;
    if (!await current()) return stale();
    if (orphanTranscript) {
      const recovered = await readArtifact(orphanTranscript);
      if (!await current()) return stale();
      validateTranscript(recovered);
      transcript = recovered;
      if (!await deps.repository.saveTranscript(job, record.claimId, transcriptKey)) return stale();
    } else if (record.transcriptKey) {
      const stored = await deps.storage.get(transcriptKey);
      if (!await current()) return stale();
      if (!stored || !Number.isSafeInteger(stored.size) || stored.size <= 0 || stored.size > 2 * 1024 * 1024) throw new Error("Persisted transcript missing or oversized");
      const bytes = await stored.arrayBuffer();
      if (!await current()) return stale();
      if (bytes.byteLength === 0 || bytes.byteLength > 2 * 1024 * 1024) throw new Error("Persisted transcript oversized");
      transcript = JSON.parse(new TextDecoder().decode(bytes)) as Transcript;
      validateTranscript(transcript);
    } else {
      if (record.audioKey === `${prefix}audio/manifest.json`) {
        const stored = await deps.storage.get(record.audioKey);
        if (!await current()) return stale();
        if (!stored || stored.contentType !== "application/json" || !Number.isSafeInteger(stored.size) || stored.size < 1 || stored.size > 65_536) throw new Error("Invalid audio manifest size or type");
        const bytes = await stored.arrayBuffer();
        if (!await current()) return stale();
        if (bytes.byteLength !== stored.size || bytes.byteLength > 65_536) throw new Error("Invalid audio manifest size");
        let manifest;
        try { manifest = validateAudioManifest(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))); }
        catch { throw new Error("Invalid audio manifest"); }
        await reserve("transcription_seconds", Math.max(1, Math.ceil(manifest.totalSamples / 16000)));
        let assembled: Transcript | null;
        try {
          assembled = await transcribeChunkedAudio(job, manifest, {
            storage: deps.storage, transcriber: deps.transcriber, isCurrent: current,
            renew: () => deps.repository.renew ? deps.repository.renew(job, record.claimId) : Promise.resolve(false),
          });
        } catch (error) {
          await settle("transcription_seconds", "unknown");
          throw error;
        }
        if (!assembled) {
          await settle("transcription_seconds", "unknown");
          return stale();
        }
        await settle("transcription_seconds", "succeeded");
        transcript = assembled;
      } else {
        const limit = deps.maxAudioBytes ?? DEFAULT_MAX_AUDIO_BYTES;
        if (!Number.isSafeInteger(limit) || limit <= 0 || limit > DEFAULT_MAX_AUDIO_BYTES) throw new Error("Invalid audio limit");
        const audio = await deps.storage.get(record.audioKey);
        if (!await current()) return stale();
        if (!audio || !Number.isSafeInteger(audio.size) || audio.size <= 0 || audio.size > limit) throw new Error("Audio missing or outside size limit");
        const bytes = new Uint8Array(await audio.arrayBuffer());
        if (!await current()) return stale();
        if (bytes.byteLength === 0 || bytes.byteLength > limit) throw new Error("Audio outside size limit");
        await reserve("transcription_seconds", transcriptionSeconds(bytes));
        try {
          transcript = await deps.transcriber.transcribe({ bytes, contentType: audio.contentType });
        } catch (error) {
          await settle("transcription_seconds", "unknown");
          throw error;
        }
        await settle("transcription_seconds", "succeeded");
      }
      if (!await current()) return stale();
      validateTranscript(transcript);
      await deps.storage.put(transcriptKey, { body: new TextEncoder().encode(JSON.stringify(transcript)), contentType: "application/json" });
      if (!await deps.repository.saveTranscript(job, record.claimId, transcriptKey)) return stale();
    }
    if (!await current()) return stale();
    const orphanSummary = deps.recoverArtifacts ? await deps.storage.get(summaryKey) : null;
    if (!await current()) return stale();
    if (orphanSummary) {
      const recovered = await readArtifact(orphanSummary);
      if (!await current()) return stale();
      validateSummary(recovered, transcript);
      if (!await deps.repository.markReady(job, record.claimId, { transcriptKey, summaryKey })) return stale();
      return { status: "ready" };
    }
    await reserve("summary_requests", 1);
    let raw: string;
    try {
      raw = await deps.summarizer.summarize(transcript);
    } catch (error) {
      await settle("summary_requests", "unknown");
      throw error;
    }
    await settle("summary_requests", "succeeded");
    if (!await current()) return stale();
    const summary: unknown = JSON.parse(raw);
    validateSummary(summary, transcript);
    const summaryBytes = new TextEncoder().encode(JSON.stringify(summary));
    // Recovery reads cap artifacts at 2 MiB; an oversized write would strand the job unrecoverable.
    if (summaryBytes.byteLength > 2 * 1024 * 1024) throw new Error("Persisted summary exceeds the 2 MiB recovery limit");
    await deps.storage.put(summaryKey, { body: summaryBytes, contentType: "application/json" });
    if (!await deps.repository.markReady(job, record.claimId, { transcriptKey, summaryKey })) return stale();
    return { status: "ready" };
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    try { await deps.repository.release(job, record.claimId); }
    catch (error) { if (!failed) throw error; }
  }
}
