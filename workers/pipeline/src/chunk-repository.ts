import { validateAudioManifest } from "./audio-manifest.ts";
import type { AudioManifestV1 } from "./audio-manifest.ts";
import type { ChunkCaptureAttempt, ChunkClaim, ChunkIngestionRepository, ChunkReceipt } from "./chunk-ingestion.ts";
import type { MeetingJob } from "./contracts.ts";
import type { IngestionD1Binding } from "./ingestion-repository.ts";
import { SCHEDULE_AUTHORIZATION, SCOPED_ATTEMPT_LIVE } from "./ingestion-scheduling.ts";
import { captureHash } from "./ingestion.ts";
import { objectPrefix, validateJob } from "./validation.ts";

const TTL = 24 * 60 * 60_000;
const IDENTITY = "format = 'chunked-v1' AND run_id = ? AND organization_id = ? AND meeting_id = ? AND generation = ? AND token_hash = ?";
const SCHEDULE = `SELECT b.organization_id, b.meeting_id, b.generation, b.schedule_id,
  MIN(CAST(ROUND((julianday(e.end_time) - 2440587.5) * 86400000) AS INTEGER) + 900000, s.dispatched_at + 86400000) AS expires_at
  FROM capture_run_bindings b JOIN capture_schedules s ON s.id = b.schedule_id
  JOIN calendar_events e ON e.organization_id = s.organization_id AND e.id = s.meeting_id
  JOIN capture_policies p ON p.organization_id = s.organization_id
  JOIN oauth_connections c ON c.organization_id = s.organization_id AND c.provider = 'google'
  WHERE b.run_id = ? AND b.organization_id = s.organization_id AND b.meeting_id = s.meeting_id
  AND s.run_id = b.run_id AND s.generation = b.generation AND s.dispatched_at IS NOT NULL
  AND s.status IN ('dispatched', 'awaiting_admission') AND ${SCHEDULE_AUTHORIZATION}`;
const LIVE = `current = 1 AND tombstoned = 0 AND expires_at > ?
  AND NOT EXISTS (SELECT 1 FROM deleted_meetings d WHERE d.organization_id = capture_attempts.organization_id AND d.meeting_id = capture_attempts.meeting_id)
  AND NOT EXISTS (SELECT 1 FROM meeting_heads h WHERE h.organization_id = capture_attempts.organization_id
    AND h.meeting_id = capture_attempts.meeting_id AND (h.tombstoned = 1 OR h.generation != capture_attempts.generation))
  AND NOT EXISTS (SELECT 1 FROM meeting_jobs j WHERE j.organization_id = capture_attempts.organization_id
    AND j.meeting_id = capture_attempts.meeting_id AND j.generation = capture_attempts.generation AND j.tombstoned = 1)`;
const RECEIPT = "seq = ? AND start_sample = ? AND sample_count = ? AND wav_bytes = ? AND sha256 = ?";
const EXACT = `? = capture_attempts.run_id AND (SELECT COUNT(*) FROM capture_chunks c WHERE c.run_id = capture_attempts.run_id) = json_array_length(?)
  AND NOT EXISTS (SELECT 1 FROM json_each(?) m WHERE NOT EXISTS (SELECT 1 FROM capture_chunks c
    WHERE c.run_id = capture_attempts.run_id AND c.accepted = 1 AND c.seq = json_extract(m.value, '$.seq')
    AND c.start_sample = json_extract(m.value, '$.startSample') AND c.sample_count = json_extract(m.value, '$.sampleCount')
    AND c.wav_bytes = json_extract(m.value, '$.wavBytes') AND c.sha256 = json_extract(m.value, '$.sha256')))`;
interface Row {
  run_id: string; organization_id: string; meeting_id: string; generation: number; token_hash: string;
  expires_at: number; max_bytes: number; max_total_samples: number; max_chunks: number;
  current: number; tombstoned: number; schedule_id: string | null; accepted: number; manifest_digest: string | null;
}
function attempt(row: Row): ChunkCaptureAttempt {
  return { runId: row.run_id, organizationId: row.organization_id, meetingId: row.meeting_id, generation: row.generation,
    tokenHash: row.token_hash, expiresAt: row.expires_at, maxChunkBytes: row.max_bytes,
    maxTotalSamples: row.max_total_samples, maxChunks: row.max_chunks, current: row.current === 1, tombstoned: row.tombstoned === 1,
    ...(row.schedule_id ? { scheduleId: row.schedule_id } : {}) };
}
function identity(value: ChunkCaptureAttempt): unknown[] {
  validateJob(value);
  return [value.runId, value.organizationId, value.meetingId, value.generation, value.tokenHash];
}
function receiptValues(value: ChunkReceipt): unknown[] {
  return [value.seq, value.startSample, value.sampleCount, value.wavBytes, value.sha256];
}
function manifestValues(value: AudioManifestV1): unknown[] {
  const chunks = JSON.stringify(value.chunks);
  return [value.runId, chunks, chunks];
}
export class D1ChunkIngestionRepository implements ChunkIngestionRepository {
  private readonly db: IngestionD1Binding;
  private readonly uuid: () => string;
  private readonly scheduling: boolean;
  constructor(db: IngestionD1Binding, uuid: () => string = () => crypto.randomUUID(), scheduling = false) {
    this.db = db; this.uuid = uuid; this.scheduling = scheduling;
  }
  private live(): string {
    return `${LIVE} AND ((schedule_id IS NULL AND NOT EXISTS (SELECT 1 FROM capture_run_bindings b WHERE b.run_id = capture_attempts.run_id))
      OR (${this.scheduling ? "1" : "0"} = 1 AND schedule_id IS NOT NULL AND ${SCOPED_ATTEMPT_LIVE}
        AND EXISTS (SELECT 1 FROM (${SCHEDULE}) mapped WHERE mapped.schedule_id = capture_attempts.schedule_id
          AND mapped.organization_id = capture_attempts.organization_id AND mapped.meeting_id = capture_attempts.meeting_id
          AND mapped.generation = capture_attempts.generation AND capture_attempts.expires_at <= mapped.expires_at)))`;
  }
  private liveValues(value: ChunkCaptureAttempt, now: number): unknown[] { return [now, value.runId]; }
  // Accepted attempts stay reachable after the schedule completes so a retry of a lost final
  // response reports duplicate, never a false conflict; acquisition keeps the strict live fence.
  private states(): string {
    return `(accepted = 1 AND ${LIVE} AND (schedule_id IS NOT NULL OR NOT EXISTS (SELECT 1 FROM capture_run_bindings b WHERE b.run_id = capture_attempts.run_id)))
      OR (${this.live()})`;
  }
  async scheduledIdentity(runId: string): Promise<(MeetingJob & { scheduleId: string; expiresAt: number }) | null> {
    if (!this.scheduling) return null;
    const row = await this.db.prepare(SCHEDULE).bind(runId).first<{
      organization_id: string; meeting_id: string; generation: number; schedule_id: string; expires_at: number;
    }>();
    return row ? { organizationId: row.organization_id, meetingId: row.meeting_id, generation: row.generation,
      scheduleId: row.schedule_id, expiresAt: row.expires_at } : null;
  }
  async register(value: ChunkCaptureAttempt): Promise<ChunkCaptureAttempt | null> {
    validateJob(value);
    const now = Date.now();
    const mapped = await this.scheduledIdentity(value.runId);
    if (value.scheduleId && (!mapped || mapped.organizationId !== value.organizationId || mapped.meetingId !== value.meetingId ||
      mapped.generation !== value.generation || mapped.scheduleId !== value.scheduleId || mapped.expiresAt !== value.expiresAt)) return null;
    const guard = value.scheduleId
      ? `EXISTS (SELECT 1 FROM (${SCHEDULE}) mapped WHERE mapped.organization_id = ? AND mapped.meeting_id = ?
          AND mapped.generation = ? AND mapped.schedule_id = ? AND mapped.expires_at = ?)`
      : "NOT EXISTS (SELECT 1 FROM capture_run_bindings WHERE run_id = ?) AND ? = ? AND ? = 1 AND ? <= ?";
    const guardValues = value.scheduleId
      ? [value.runId, value.organizationId, value.meetingId, value.generation, value.scheduleId, value.expiresAt]
      : [value.runId, value.meetingId, value.runId, value.generation, value.expiresAt, now + TTL];
    await this.db.prepare(`INSERT INTO capture_attempts
      (run_id, organization_id, meeting_id, generation, token_hash, expires_at, max_bytes, schedule_id, format, max_total_samples, max_chunks)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, 'chunked-v1', ?, ? WHERE ${guard} AND ? > ?
      AND ? = 20971520 AND ? = 172800000 AND ? = 18
      AND NOT EXISTS (SELECT 1 FROM meeting_heads WHERE organization_id = ? AND meeting_id = ?)
      AND NOT EXISTS (SELECT 1 FROM meeting_jobs WHERE organization_id = ? AND meeting_id = ?)
      AND NOT EXISTS (SELECT 1 FROM deleted_meetings WHERE organization_id = ? AND meeting_id = ?)
      ON CONFLICT DO NOTHING`).bind(value.runId, value.organizationId, value.meetingId, value.generation, value.tokenHash,
        value.expiresAt, value.maxChunkBytes, value.scheduleId ?? null, value.maxTotalSamples, value.maxChunks, ...guardValues,
        value.expiresAt, now, value.maxChunkBytes, value.maxTotalSamples, value.maxChunks,
        value.organizationId, value.meetingId, value.organizationId, value.meetingId, value.organizationId, value.meetingId).run();
    const row = await this.db.prepare(`SELECT * FROM capture_attempts WHERE format = 'chunked-v1' AND run_id = ?
      AND organization_id = ? AND meeting_id = ? AND generation = ? AND schedule_id IS ? AND ${this.live()}`)
      .bind(value.runId, value.organizationId, value.meetingId, value.generation, value.scheduleId ?? null,
        ...this.liveValues(value, now)).first<Row>();
    return row ? attempt(row) : null;
  }
  async authorize(runId: string, tokenHash: string): Promise<ChunkCaptureAttempt | null> {
    const row = await this.db.prepare(`SELECT * FROM capture_attempts WHERE format = 'chunked-v1' AND run_id = ? AND token_hash = ? AND (${this.states()})`)
      .bind(runId, tokenHash, Date.now(), Date.now(), runId).first<Row>();
    return row ? attempt(row) : null;
  }
  async claimChunk(value: ChunkCaptureAttempt, receipt: ChunkReceipt, now: number): Promise<ChunkClaim> {
    const claimId = this.uuid();
    const values = [...identity(value), ...this.liveValues(value, now)];
    const result = await this.db.batch([
      this.db.prepare(`UPDATE capture_attempts SET claim_id = ?, claim_until = ?, claim_kind = 'chunk', claim_seq = ?
        WHERE ${IDENTITY} AND ${this.live()} AND accepted = 0 AND manifest_digest IS NULL
        AND (claim_id IS NULL OR claim_until <= ?) AND ? >= 0 AND ? < max_chunks AND ? > 0
        AND ? >= 0 AND ? + ? <= max_total_samples AND ? = 44 + 2 * ? AND ? <= max_bytes
        AND NOT EXISTS (SELECT 1 FROM capture_chunks WHERE run_id = capture_attempts.run_id AND seq = ?
          AND NOT (${RECEIPT}))
        AND NOT EXISTS (SELECT 1 FROM capture_chunks WHERE run_id = capture_attempts.run_id AND seq = ? AND accepted = 1)`)
        .bind(claimId, now + 60_000, receipt.seq, ...values, now, receipt.seq, receipt.seq, receipt.sampleCount,
          receipt.startSample, receipt.startSample, receipt.sampleCount, receipt.wavBytes, receipt.sampleCount, receipt.wavBytes,
          receipt.seq, ...receiptValues(receipt), receipt.seq),
      this.db.prepare(`INSERT INTO capture_chunks (run_id, seq, start_sample, sample_count, wav_bytes, sha256)
        SELECT run_id, ?, ?, ?, ?, ? FROM capture_attempts WHERE ${IDENTITY} AND claim_id = ? AND claim_kind = 'chunk' AND claim_seq = ?
        ON CONFLICT (run_id, seq) DO NOTHING`).bind(...receiptValues(receipt), ...identity(value), claimId, receipt.seq),
    ]);
    if (result[0].meta.changes === 1) return { status: "acquired", claimId };
    const row = await this.db.prepare(`SELECT * FROM capture_attempts WHERE ${IDENTITY} AND (${this.states()})`)
      .bind(...identity(value), now, now, value.runId).first<Row>();
    if (!row) return { status: "stale" };
    const pinned = await this.db.prepare("SELECT * FROM capture_chunks WHERE run_id = ? AND seq = ?")
      .bind(value.runId, receipt.seq).first<{ start_sample: number; sample_count: number; wav_bytes: number; sha256: string; accepted: number }>();
    if (pinned && (pinned.start_sample !== receipt.startSample || pinned.sample_count !== receipt.sampleCount ||
      pinned.wav_bytes !== receipt.wavBytes || pinned.sha256 !== receipt.sha256)) return { status: "conflict" };
    return { status: pinned?.accepted === 1 ? "duplicate" : "busy" };
  }
  async completeChunk(value: ChunkCaptureAttempt, claimId: string, receipt: ChunkReceipt, now: number): Promise<boolean> {
    const result = await this.db.prepare(`UPDATE capture_chunks SET accepted = 1 WHERE run_id = ? AND ${RECEIPT} AND accepted = 0
      AND EXISTS (SELECT 1 FROM capture_attempts WHERE ${IDENTITY} AND ${this.live()} AND accepted = 0
        AND claim_id = ? AND claim_until > ? AND claim_kind = 'chunk' AND claim_seq = capture_chunks.seq)`)
      .bind(value.runId, ...receiptValues(receipt), ...identity(value), ...this.liveValues(value, now), claimId, now).run();
    return result.meta.changes === 1;
  }
  async release(value: ChunkCaptureAttempt, claimId: string): Promise<void> {
    await this.db.prepare(`UPDATE capture_attempts SET claim_id = NULL, claim_until = NULL, claim_kind = NULL, claim_seq = NULL
      WHERE ${IDENTITY} AND claim_id = ?`).bind(...identity(value), claimId).run();
  }
  async claimManifest(value: ChunkCaptureAttempt, manifest: AudioManifestV1, now: number): Promise<ChunkClaim> {
    const valid = validateAudioManifest(manifest);
    const digest = await captureHash(JSON.stringify(valid));
    const claimId = this.uuid();
    const values = [...identity(value), ...this.liveValues(value, now)];
    const row = await this.db.prepare(`UPDATE capture_attempts SET claim_id = ?, claim_until = ?, claim_kind = 'manifest',
      claim_seq = NULL, manifest_digest = ?, checksum = ? WHERE ${IDENTITY} AND ${this.live()}
      AND accepted = 0 AND (manifest_digest IS NULL OR manifest_digest = ?) AND (claim_id IS NULL OR claim_until <= ?) AND ${EXACT}
      RETURNING claim_id`).bind(claimId, now + 60_000, digest, digest, ...values, digest, now, ...manifestValues(valid)).first();
    if (row) return { status: "acquired", claimId };
    const state = await this.db.prepare(`SELECT *, (${EXACT}) AS exact FROM capture_attempts WHERE ${IDENTITY} AND (${this.states()})`)
      .bind(...manifestValues(valid), ...identity(value), now, now, value.runId).first<Row & { exact: number }>();
    if (!state) return { status: "stale" };
    if (!state.exact || (state.manifest_digest !== null && state.manifest_digest !== digest)) return { status: "conflict" };
    return { status: state.accepted === 1 ? "duplicate" : "busy" };
  }
  async completeManifest(value: ChunkCaptureAttempt, claimId: string, manifest: AudioManifestV1, now: number): Promise<boolean> {
    const valid = validateAudioManifest(manifest);
    const digest = await captureHash(JSON.stringify(valid));
    const fence = `${IDENTITY} AND ${this.live()} AND claim_id = ? AND claim_until > ? AND claim_kind = 'manifest'
      AND manifest_digest = ? AND checksum = ? AND ${EXACT}`;
    const values = [...identity(value), ...this.liveValues(value, now), claimId, now, digest, digest, ...manifestValues(valid)];
    const accepted = `${fence} AND accepted = 1`;
    // D1 batches roll back acceptance and all published references together.
    const results = await this.db.batch([
      this.db.prepare(`UPDATE capture_attempts SET accepted = 1 WHERE ${fence} AND accepted = 0
        AND NOT EXISTS (SELECT 1 FROM meeting_jobs j WHERE j.organization_id = capture_attempts.organization_id
          AND j.meeting_id = capture_attempts.meeting_id AND j.generation = capture_attempts.generation)
        AND NOT EXISTS (SELECT 1 FROM processing_outbox o WHERE o.run_id = capture_attempts.run_id)`).bind(...values),
      this.db.prepare(`INSERT INTO meeting_heads (organization_id, meeting_id, generation)
        SELECT organization_id, meeting_id, generation FROM capture_attempts WHERE ${accepted}
        ON CONFLICT (organization_id, meeting_id) DO NOTHING`).bind(...values),
      this.db.prepare(`INSERT INTO meeting_jobs (organization_id, meeting_id, generation, audio_key, created_at, audio_expires_at, results_expires_at)
        SELECT organization_id, meeting_id, generation, ?, ?,
          ? + COALESCE((SELECT audio_days FROM retention_policies p WHERE p.organization_id = capture_attempts.organization_id), 7) * 86400000,
          ? + COALESCE((SELECT result_days FROM retention_policies p WHERE p.organization_id = capture_attempts.organization_id), 90) * 86400000
        FROM capture_attempts WHERE ${accepted}`).bind(`${objectPrefix(value)}audio/manifest.json`, now, now, now, ...values),
      this.db.prepare(`INSERT INTO processing_outbox (run_id, organization_id, meeting_id, generation, created_at)
        SELECT run_id, organization_id, meeting_id, generation, ? FROM capture_attempts WHERE ${accepted}`).bind(now, ...values),
      this.db.prepare(`UPDATE capture_attempts SET claim_id = NULL, claim_until = NULL, claim_kind = NULL, claim_seq = NULL WHERE ${accepted}`).bind(...values),
    ]);
    return results[0].meta.changes === 1;
  }
  async authorizeRevoked(runId: string, tokenHash: string, now: number): Promise<ChunkCaptureAttempt | null> {
    const row = await this.db.prepare(`SELECT * FROM capture_attempts WHERE format = 'chunked-v1'
      AND run_id = ? AND token_hash = ? AND current = 0 AND tombstoned = 1 AND accepted = 0 AND expires_at > ?`)
      .bind(runId, tokenHash, now).first<Row>();
    return row ? attempt(row) : null;
  }
  async revoke(value: ChunkCaptureAttempt, now: number): Promise<boolean> {
    const result = await this.db.prepare(`UPDATE capture_attempts SET tombstoned = 1, current = 0 WHERE ${IDENTITY} AND ${this.live()} AND accepted = 0`)
      .bind(...identity(value), ...this.liveValues(value, now)).run();
    return result.meta.changes === 1;
  }
}
