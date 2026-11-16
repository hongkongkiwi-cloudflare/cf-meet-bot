import type { CaptureAttempt, IngestionRepository, UploadClaim } from "./ingestion-contract.ts";
import type { D1Binding, D1Statement } from "./repository.ts";
import { objectPrefix, validateJob } from "./validation.ts";
import { SCHEDULE_AUTHORIZATION, SCOPED_ATTEMPT_LIVE } from "./ingestion-scheduling.ts";

export interface IngestionD1Statement extends D1Statement {
  bind(...values: unknown[]): IngestionD1Statement;
  all<T>(): Promise<{ results: T[] }>;
}
export interface IngestionD1Binding extends D1Binding {
  prepare(sql: string): IngestionD1Statement;
  batch(statements: IngestionD1Statement[]): Promise<Array<{ meta: { changes: number } }>>;
}
const CLAIM_MS = 60_000;
const IDENTITY = "format = 'legacy' AND run_id = ? AND organization_id = ? AND meeting_id = ? AND generation = ? AND token_hash = ?";
const NOT_DELETED = `NOT EXISTS (SELECT 1 FROM deleted_meetings d WHERE d.organization_id = capture_attempts.organization_id
  AND d.meeting_id = capture_attempts.meeting_id)`;
const LIVE = `current = 1 AND tombstoned = 0 AND expires_at > ? AND ${NOT_DELETED}
  AND NOT EXISTS (SELECT 1 FROM meeting_heads h WHERE h.organization_id = capture_attempts.organization_id
    AND h.meeting_id = capture_attempts.meeting_id AND (h.tombstoned = 1 OR h.generation != capture_attempts.generation))
  AND NOT EXISTS (SELECT 1 FROM meeting_jobs j WHERE j.organization_id = capture_attempts.organization_id
    AND j.meeting_id = capture_attempts.meeting_id AND j.generation = capture_attempts.generation AND j.tombstoned = 1)`;
interface Row {
  run_id: string; organization_id: string; meeting_id: string; generation: number; token_hash: string;
  expires_at: number; max_bytes: number; current: number; tombstoned: number; schedule_id?: string | null;
}
function attempt(row: Row): CaptureAttempt {
  return { runId: row.run_id, organizationId: row.organization_id, meetingId: row.meeting_id,
    generation: row.generation, tokenHash: row.token_hash, expiresAt: row.expires_at, maxBytes: row.max_bytes,
    current: row.current === 1, tombstoned: row.tombstoned === 1,
    ...(row.schedule_id ? { scheduleId: row.schedule_id } : {}) };
}
function identity(value: CaptureAttempt): unknown[] {
  validateJob(value);
  return [value.runId, value.organizationId, value.meetingId, value.generation, value.tokenHash];
}
export class D1IngestionRepository implements IngestionRepository {
  private readonly db: IngestionD1Binding;
  private readonly uuid: () => string;
  private readonly scheduling: boolean;
  constructor(db: IngestionD1Binding, uuid: () => string = () => crypto.randomUUID(), scheduling = false) { this.db = db; this.uuid = uuid; this.scheduling = scheduling; }
  async scheduledIdentity(runId: string): Promise<{ organizationId: string; meetingId: string; generation: number; scheduleId: string; expiresAt: number } | null> {
    if (!this.scheduling) return null;
    const row = await this.db.prepare(`SELECT b.organization_id, b.meeting_id, b.generation, b.schedule_id, e.end_time, s.dispatched_at
      FROM capture_run_bindings b JOIN capture_schedules s ON s.id = b.schedule_id
      JOIN calendar_events e ON e.organization_id = s.organization_id AND e.id = s.meeting_id
      JOIN capture_policies p ON p.organization_id = s.organization_id
      JOIN oauth_connections c ON c.organization_id = s.organization_id AND c.provider = 'google'
      WHERE b.run_id = ? AND s.run_id = b.run_id AND s.generation = b.generation
      AND s.status IN ('dispatched', 'awaiting_admission') AND ${SCHEDULE_AUTHORIZATION}`)
      .bind(runId).first<{ organization_id: string; meeting_id: string; generation: number; schedule_id: string; end_time: string; dispatched_at: number }>();
    return row ? { organizationId: row.organization_id, meetingId: row.meeting_id, generation: row.generation, scheduleId: row.schedule_id,
      expiresAt: Math.min(Date.parse(row.end_time) + 15 * 60_000, row.dispatched_at + 24 * 60 * 60_000) } : null;
  }
  async registerScheduled(value: CaptureAttempt): Promise<CaptureAttempt | null> {
    validateJob(value);
    await this.db.prepare(`INSERT INTO capture_attempts
      (run_id, organization_id, meeting_id, generation, token_hash, expires_at, max_bytes, schedule_id)
      SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM capture_run_bindings b
        JOIN capture_schedules s ON s.id = b.schedule_id
        JOIN calendar_events e ON e.organization_id = s.organization_id AND e.id = s.meeting_id
        JOIN capture_policies p ON p.organization_id = s.organization_id
        JOIN oauth_connections c ON c.organization_id = s.organization_id AND c.provider = 'google'
        WHERE b.run_id = ? AND b.organization_id = ? AND b.meeting_id = ? AND b.generation = ? AND b.schedule_id = ?
        AND s.run_id = b.run_id AND s.generation = b.generation AND s.status IN ('dispatched', 'awaiting_admission')
        AND ${SCHEDULE_AUTHORIZATION})
      AND NOT EXISTS (SELECT 1 FROM meeting_heads WHERE organization_id = ? AND meeting_id = ?)
      AND NOT EXISTS (SELECT 1 FROM meeting_jobs WHERE organization_id = ? AND meeting_id = ?)
      ON CONFLICT(run_id) DO NOTHING`).bind(value.runId, value.organizationId, value.meetingId, value.generation,
        value.tokenHash, value.expiresAt, value.maxBytes, value.scheduleId, value.runId, value.organizationId,
        value.meetingId, value.generation, value.scheduleId, value.organizationId, value.meetingId, value.organizationId, value.meetingId).run();
    const row = await this.db.prepare(`SELECT * FROM capture_attempts WHERE format = 'legacy' AND run_id = ? AND organization_id = ?
      AND meeting_id = ? AND generation = ? AND schedule_id = ? AND ${LIVE} AND ${SCOPED_ATTEMPT_LIVE}`)
      .bind(value.runId, value.organizationId, value.meetingId, value.generation, value.scheduleId, Date.now()).first<Row>();
    return row ? attempt(row) : null;
  }
  async register(value: CaptureAttempt): Promise<CaptureAttempt | null> {
    validateJob(value);
    if (this.scheduling && await this.db.prepare("SELECT 1 FROM capture_run_bindings WHERE run_id = ?").bind(value.runId).first()) return null;
    await this.db.prepare(`INSERT INTO capture_attempts
      (run_id, organization_id, meeting_id, generation, token_hash, expires_at, max_bytes)
      SELECT ?, ?, ?, ?, ?, ?, ?
      WHERE ${this.scheduling ? "NOT EXISTS (SELECT 1 FROM capture_run_bindings WHERE run_id = ?) AND " : ""}NOT EXISTS (SELECT 1 FROM meeting_heads WHERE organization_id = ? AND meeting_id = ?)
        AND NOT EXISTS (SELECT 1 FROM meeting_jobs WHERE organization_id = ? AND meeting_id = ?)
        AND NOT EXISTS (SELECT 1 FROM deleted_meetings WHERE organization_id = ? AND meeting_id = ?)
      ON CONFLICT(run_id) DO NOTHING`).bind(value.runId, value.organizationId, value.meetingId, value.generation,
        value.tokenHash, value.expiresAt, value.maxBytes, ...(this.scheduling ? [value.runId] : []), value.organizationId, value.meetingId, value.organizationId, value.meetingId, value.organizationId, value.meetingId).run();
    const row = await this.db.prepare(`SELECT * FROM capture_attempts WHERE format = 'legacy' AND run_id = ? AND organization_id = ?
      ${this.scheduling ? "AND schedule_id IS NULL" : ""} AND current = 1 AND tombstoned = 0 AND ${NOT_DELETED}
      AND NOT EXISTS (SELECT 1 FROM meeting_heads h WHERE h.organization_id = capture_attempts.organization_id
        AND h.meeting_id = capture_attempts.meeting_id AND (h.tombstoned = 1 OR h.generation != capture_attempts.generation))
      AND NOT EXISTS (SELECT 1 FROM meeting_jobs j WHERE j.organization_id = capture_attempts.organization_id
        AND j.meeting_id = capture_attempts.meeting_id AND j.generation = capture_attempts.generation AND j.tombstoned = 1)`)
      .bind(value.runId, value.organizationId).first<Row>();
    return row ? attempt(row) : null;
  }
  async authorize(runId: string, tokenHash: string): Promise<CaptureAttempt | null> {
    const row = await this.db.prepare(`SELECT c.*, CASE WHEN EXISTS (SELECT 1 FROM meeting_heads h
      WHERE h.organization_id = c.organization_id AND h.meeting_id = c.meeting_id
      AND (h.tombstoned = 1 OR h.generation != c.generation)) OR EXISTS (SELECT 1 FROM meeting_jobs j
      WHERE j.organization_id = c.organization_id AND j.meeting_id = c.meeting_id
      AND j.generation = c.generation AND j.tombstoned = 1) OR EXISTS (SELECT 1 FROM deleted_meetings d
      WHERE d.organization_id = c.organization_id AND d.meeting_id = c.meeting_id) THEN 0 ELSE c.current END AS current
      FROM capture_attempts c WHERE format = 'legacy' AND run_id = ? AND token_hash = ?`).bind(runId, tokenHash).first<Row>();
    if (row?.schedule_id && !await this.scheduledIdentity(runId)) row.current = 0;
    return row ? attempt(row) : null;
  }
  async claimUpload(value: CaptureAttempt, checksum: string, now: number): Promise<UploadClaim> {
    const claimId = this.uuid();
    const row = await this.db.prepare(`UPDATE capture_attempts SET claim_id = ?, claim_until = ?, checksum = ?
      WHERE ${IDENTITY} AND ${LIVE}${value.scheduleId ? ` AND ${SCOPED_ATTEMPT_LIVE}` : ""} AND accepted = 0 AND (checksum IS NULL OR checksum = ?)
      AND (claim_id IS NULL OR claim_until <= ?) RETURNING claim_id`)
      .bind(claimId, now + CLAIM_MS, checksum, ...identity(value), now, checksum, now).first<{ claim_id: string }>();
    if (row) return { status: "acquired", claimId: row.claim_id };
    const state = await this.db.prepare(`SELECT checksum, accepted, claim_id FROM capture_attempts WHERE ${IDENTITY} AND ${LIVE}${value.scheduleId ? ` AND ${SCOPED_ATTEMPT_LIVE}` : ""}`)
      .bind(...identity(value), now).first<{ checksum: string | null; accepted: number; claim_id: string | null }>();
    if (!state) return { status: "stale" };
    if (state.checksum !== null && state.checksum !== checksum) return { status: "conflict" };
    return { status: state.accepted === 1 ? "duplicate" : "busy" };
  }
  async completeUpload(value: CaptureAttempt, claimId: string, checksum: string, now: number): Promise<boolean> {
    const fence = `${IDENTITY} AND ${LIVE}${value.scheduleId ? ` AND ${SCOPED_ATTEMPT_LIVE}` : ""} AND claim_id = ? AND claim_until > ? AND checksum = ?`;
    const values = [...identity(value), now, claimId, now, checksum];
    const accepted = `${fence} AND accepted = 1`;
    // D1 batch is a transaction: a failed insert rolls back acceptance and every published reference.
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
        FROM capture_attempts WHERE ${accepted}`)
        .bind(`${objectPrefix(value)}audio`, now, now, now, ...values),
      this.db.prepare(`INSERT INTO processing_outbox (run_id, organization_id, meeting_id, generation, created_at)
        SELECT run_id, organization_id, meeting_id, generation, ? FROM capture_attempts WHERE ${accepted}`).bind(now, ...values),
      this.db.prepare(`UPDATE capture_attempts SET claim_id = NULL, claim_until = NULL WHERE ${accepted}`).bind(...values),
    ]);
    return results[0].meta.changes === 1;
  }
  async releaseUpload(value: CaptureAttempt, claimId: string): Promise<void> {
    // Keep the checksum across failures so an immutable orphan can only be retried with identical bytes.
    await this.db.prepare(`UPDATE capture_attempts SET claim_id = NULL, claim_until = NULL WHERE ${IDENTITY} AND claim_id = ?`)
      .bind(...identity(value), claimId).run();
  }
}
