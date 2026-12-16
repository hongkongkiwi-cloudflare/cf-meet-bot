export interface MeetingJob {
  organizationId: string;
  meetingId: string;
  generation: number;
}

export interface TranscriptSegment {
  id: string;
  startMs: number;
  endMs: number;
  text: string;
  speaker: string | null;
}

export interface Transcript {
  segments: TranscriptSegment[];
}

export interface Summary {
  overview: string;
  decisions: Array<{ text: string; evidence: string[] }>;
  actions: Array<{ text: string; evidence: string[]; owner: string | null; due: string | null }>;
}

export interface MeetingRecord extends MeetingJob {
  claimId: string;
  state: "pending" | "transcribed" | "ready";
  tombstoned: boolean;
  audioKey: string;
  transcriptKey: string | null;
}

export interface JobRepository {
  // Claim acquisition is durable and exclusive; null means another worker owns it.
  claim(job: MeetingJob): Promise<MeetingRecord | null>;
  isCurrent(job: MeetingJob, claimId: string): Promise<boolean>;
  renew?(job: MeetingJob, claimId: string): Promise<boolean>;
  // Both writes atomically check the claim, generation and absence of a tombstone.
  saveTranscript(job: MeetingJob, claimId: string, transcriptKey: string): Promise<boolean>;
  markReady(job: MeetingJob, claimId: string, output: { transcriptKey: string; summaryKey: string }): Promise<boolean>;
  release(job: MeetingJob, claimId: string): Promise<void>;
  recordFailure?(job: MeetingJob, code: "processing_exhausted" | "usage_limit", attempts: number): Promise<void>;
}

export interface StoredObject {
  size: number;
  contentType: string;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface PrivateStorage {
  get(key: string): Promise<StoredObject | null>;
  // Objects remain private. Only the fenced repository commit publishes references.
  put(key: string, object: { body: Uint8Array; contentType: string }): Promise<void>;
}

export interface PipelineDependencies {
  repository: JobRepository;
  storage: PrivateStorage;
  transcriber: {
    transcribe(audio: { bytes: Uint8Array; contentType: string }): Promise<Transcript>;
  };
  summarizer: {
    summarize(transcript: Transcript): Promise<string>;
  };
  maxAudioBytes?: number;
  recoverArtifacts?: boolean;
  quota?: import("./quota.ts").InferenceQuota;
}

export type ProcessResult =
  | { status: "ready" }
  | { status: "skipped"; reason: "busy" | "complete" | "stale" };

export const DEFAULT_MAX_AUDIO_BYTES = 20 * 1024 * 1024;

// IDs are 1-128 ASCII letters/digits/underscore/hyphen, starting alphanumeric;
// generation is a positive safe integer. Invalid jobs reject before any I/O.
// Keys: organizations/{organizationId}/meetings/{meetingId}/generations/{generation}/
// followed by audio, transcript.json or summary.json. Missing, empty and oversized
// audio reject before inference; size is checked both before and after reading.
// Provider segments must have unique nonempty IDs, finite ordered nonnegative ms,
// nonempty text and speaker string|null. Summary JSON must exactly match Summary,
// with nonempty overview/text/evidence and references only to existing segment IDs.
// Unknown owners/dates remain null; validation does not establish factual entailment.
// Revalidate after awaits before further inference/publication. A lost fence skips;
// private orphan objects may remain if a final CAS loses the deletion race.
// Persist transcript before summarization so a failed summary retry reuses it.
// Release the lease even on failure, without replacing an earlier error.
export { processMeeting } from "./pipeline.ts";
