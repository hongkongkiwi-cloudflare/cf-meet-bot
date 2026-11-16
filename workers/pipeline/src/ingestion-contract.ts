import type { MeetingJob, PrivateStorage } from "./contracts.ts";

export const MAX_CAPTURE_AUDIO_BYTES = 20 * 1024 * 1024;
export const CAPTURE_ATTEMPT_TTL_MS = 15 * 60 * 1000;

export interface CaptureAttempt extends MeetingJob {
  runId: string;
  scheduleId?: string;
  tokenHash: string;
  expiresAt: number;
  maxBytes: number;
  current: boolean;
  tombstoned: boolean;
}

export type UploadClaim =
  | { status: "acquired"; claimId: string }
  | { status: "duplicate" | "conflict" | "stale" | "busy" };

export interface IngestionRepository {
  // Insert or return the existing immutable attempt; never renew expiry or resurrect deleted runs.
  register(attempt: CaptureAttempt): Promise<CaptureAttempt | null>;
  authorize(runId: string, tokenHash: string): Promise<CaptureAttempt | null>;
  scheduledIdentity?(runId: string): Promise<{ organizationId: string; meetingId: string; generation: number; scheduleId: string; expiresAt: number } | null>;
  registerScheduled?(attempt: CaptureAttempt): Promise<CaptureAttempt | null>;
  // Atomically fence current generation, expiry, deletion, checksum and exclusive upload ownership.
  claimUpload(attempt: CaptureAttempt, checksum: string, now: number): Promise<UploadClaim>;
  // One atomic transaction accepts the checksum and inserts the meeting head, job and unique outbox entry.
  completeUpload(attempt: CaptureAttempt, claimId: string, checksum: string, now: number): Promise<boolean>;
  releaseUpload(attempt: CaptureAttempt, claimId: string): Promise<void>;
}

export interface IngestionDependencies {
  adminToken: string | undefined;
  schedulerToken?: string;
  signingKey: string | undefined;
  organizationId: string | undefined;
  repository: IngestionRepository;
  storage: Pick<PrivateStorage, "put">;
  // Dispatch only this run's pending durable outbox entry; retries must not republish a sent entry.
  outbox: { dispatch(runId: string): Promise<void> };
  now(): number;
}

// Only GET /health is public. Both registration paths authenticate before reading their bounded JSON body.
// Admin POST /internal/capture-attempts accepts exactly {runId: canonical UUID}.
// Legacy runs use configured organizationId, meetingId=runId, generation=1 and a 15-minute expiry.
// Scheduled admin retries resolve the existing live server mapping, never caller-selected tenant fields.
// Scheduler POST /internal/capture-attempts/scoped uses a distinct >=32-byte secret and requires
// {runId,organizationId,meetingId,generation,scheduleId} to match the dispatched shared-D1 schedule.
// Scheduled expiry is the trusted event end plus 15 minutes, capped at 24 hours after dispatch.
// Both return 201 {runId,token,uploadPath,expiresAt}; retries never extend the persisted expiry.
// HMAC-SHA256 signs JSON.stringify([organizationId,meetingId,generation,expiresAt,maxBytes]).
// Legacy values produce the unchanged token. Store only SHA-256 hex of the capability.
// Signing, admin and scheduler secrets are separate; maxBytes and absolute expiry are server-owned.
// Reissuing a capability cannot extend its persisted expiry or resurrect a stale/deleted attempt.
// PUT /internal/capture-attempts/{runId}/audio requires that run's Bearer attemptToken.
// Authenticate before body reads; reject query strings and noncanonical IDs. No caller-selected URLs/keys.
// Accept only standard 44-byte-header WAV, PCM16LE mono 16kHz with nonempty aligned samples.
// Verify RIFF/data lengths, fixed format fields, actual and declared byte counts and total <=20MiB.
// Private key: organizations/{organizationId}/meetings/{meetingId}/generations/{generation}/audio.
// Scheduled body admission and final publication revalidate policy, invitation, connection and cancellation.
// Claim before storage write; complete under the same fence, release ownership after failure.
// Same checksum retry returns 202 without rewriting audio or creating another job/outbox entry.
// Expired tokens return 410, stale/deleted/conflicting/busy uploads 409, invalid auth 401,
// invalid input 400, unsupported media 415, oversized audio 413, unavailable config/storage/outbox 503.
// A dispatch failure leaves accepted durable work retryable through the same upload, returning 503.
export { handleIngestion } from "./ingestion.ts";
