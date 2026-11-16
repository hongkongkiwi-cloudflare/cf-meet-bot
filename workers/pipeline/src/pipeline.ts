import { DEFAULT_MAX_AUDIO_BYTES } from "./contracts.ts";
import type { MeetingJob, PipelineDependencies, ProcessResult, StoredObject, Transcript } from "./contracts.ts";
import { objectPrefix, validateJob, validateSummary, validateTranscript } from "./validation.ts";
import { validateAudioManifest } from "./audio-manifest.ts";
import { transcribeChunkedAudio } from "./chunk-processing.ts";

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
        const assembled = await transcribeChunkedAudio(job, manifest, {
          storage: deps.storage, transcriber: deps.transcriber, isCurrent: current,
          renew: () => deps.repository.renew ? deps.repository.renew(job, record.claimId) : Promise.resolve(false),
        });
        if (!assembled) return stale();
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
        transcript = await deps.transcriber.transcribe({ bytes, contentType: audio.contentType });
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
    const raw = await deps.summarizer.summarize(transcript);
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
