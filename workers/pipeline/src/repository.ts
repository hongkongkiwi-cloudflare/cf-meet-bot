import type { JobRepository, MeetingJob, MeetingRecord } from "./contracts.ts";
import { objectPrefix, validateJob } from "./validation.ts";

export interface D1Statement {
  bind(...values: unknown[]): D1Statement;
  first<T>(): Promise<T | null>;
  run(): Promise<{ meta: { changes: number } }>;
}
export interface D1Binding { prepare(sql: string): D1Statement }
// Longer than both provider deadlines combined. Expired owners cannot commit.
const LEASE_MS = 15 * 60 * 1000;
const LIVE = `EXISTS (SELECT 1 FROM meeting_heads h WHERE h.organization_id = meeting_jobs.organization_id
  AND h.meeting_id = meeting_jobs.meeting_id AND h.generation = meeting_jobs.generation AND h.tombstoned = 0)
  AND NOT EXISTS (SELECT 1 FROM deleted_meetings d WHERE d.organization_id = meeting_jobs.organization_id AND d.meeting_id = meeting_jobs.meeting_id)`;
const IDENTITY = "organization_id = ? AND meeting_id = ? AND generation = ?";
interface Row { claim_id: string; state: MeetingRecord["state"]; audio_key: string; transcript_key: string | null }

export class D1JobRepository implements JobRepository {
  private readonly db: D1Binding;
  private readonly now: () => number;
  private readonly uuid: () => string;
  constructor(db: D1Binding, now: () => number = Date.now, uuid: () => string = () => crypto.randomUUID()) { this.db = db; this.now = now; this.uuid = uuid; }
  private identity(job: MeetingJob): [string, string, number] {
    validateJob(job);
    return [job.organizationId, job.meetingId, job.generation];
  }
  async claim(job: MeetingJob): Promise<MeetingRecord | null> {
    const identity = this.identity(job);
    const now = this.now();
    const claimId = this.uuid();
    const row = await this.db.prepare(`UPDATE meeting_jobs SET claim_id = ?, lease_until = ?
      WHERE ${IDENTITY} AND tombstoned = 0 AND ${LIVE}
      AND (claim_id IS NULL OR lease_until <= ?)
      RETURNING claim_id, state, audio_key, transcript_key`).bind(claimId, now + LEASE_MS, ...identity, now).first<Row>();
    if (row) {
      const prefix = objectPrefix(job);
      if ((row.audio_key !== `${prefix}audio` && row.audio_key !== `${prefix}audio/manifest.json`) || (row.transcript_key !== null && row.transcript_key !== `${prefix}transcript.json`)) {
        try { await this.release(job, claimId); } catch { /* Preserve the corruption signal if conditional release fails. */ }
        throw new Error("Corrupt meeting artifact references");
      }
      return { ...job, claimId: row.claim_id, state: row.state, tombstoned: false, audioKey: row.audio_key, transcriptKey: row.transcript_key };
    }
    const live = await this.db.prepare(`SELECT 1 AS present FROM meeting_jobs WHERE ${IDENTITY} AND tombstoned = 0 AND ${LIVE}`).bind(...identity).first<{ present: number }>();
    if (live) return null;
    // Missing, superseded and deleted generations are terminal queue deliveries.
    return { ...job, claimId, state: "pending", tombstoned: true, audioKey: `${objectPrefix(job)}audio`, transcriptKey: null };
  }
  async recordExhausted(job: MeetingJob, attempts: number): Promise<void> {
    if (!Number.isSafeInteger(attempts) || attempts < 5) throw new Error("Invalid exhausted attempt count");
    await this.recordFailure(job, "processing_exhausted", attempts);
  }
  async recordFailure(job: MeetingJob, code: "processing_exhausted" | "usage_limit", attempts: number): Promise<void> {
    const identity = this.identity(job);
    if (!["processing_exhausted", "usage_limit"].includes(code) || !Number.isSafeInteger(attempts) || attempts < 1) throw new Error("Invalid processing failure");
    await this.db.prepare(`INSERT INTO processing_failures (organization_id, meeting_id, generation, code, attempts, recorded_at)
      SELECT organization_id, meeting_id, generation, ?, ?, ? FROM meeting_jobs
      WHERE ${IDENTITY} AND tombstoned = 0 AND state != 'ready' AND ${LIVE}
      ON CONFLICT (organization_id, meeting_id, generation) DO UPDATE SET
        code = excluded.code, attempts = MAX(processing_failures.attempts, excluded.attempts), recorded_at = excluded.recorded_at`)
      .bind(code, attempts, this.now(), ...identity).run();
  }
  async isCurrent(job: MeetingJob, claimId: string): Promise<boolean> {
    return await this.db.prepare(`SELECT 1 AS present FROM meeting_jobs WHERE ${IDENTITY}
      AND claim_id = ? AND lease_until > ? AND tombstoned = 0 AND ${LIVE}`).bind(...this.identity(job), claimId, this.now()).first() !== null;
  }
  async renew(job: MeetingJob, claimId: string): Promise<boolean> {
    const now = this.now();
    const result = await this.db.prepare(`UPDATE meeting_jobs SET lease_until = ? WHERE ${IDENTITY}
      AND claim_id = ? AND lease_until > ? AND tombstoned = 0 AND ${LIVE}`)
      .bind(now + LEASE_MS, ...this.identity(job), claimId, now).run();
    return result.meta.changes === 1;
  }
  async saveTranscript(job: MeetingJob, claimId: string, transcriptKey: string): Promise<boolean> {
    if (transcriptKey !== `${objectPrefix(job)}transcript.json`) throw new Error("Invalid transcript key");
    return this.commit(job, claimId, "state = 'transcribed', transcript_key = ?", [transcriptKey], "state IN ('pending', 'transcribed')");
  }
  async markReady(job: MeetingJob, claimId: string, output: { transcriptKey: string; summaryKey: string }): Promise<boolean> {
    const prefix = objectPrefix(job);
    if (output.transcriptKey !== `${prefix}transcript.json` || output.summaryKey !== `${prefix}summary.json`) throw new Error("Invalid artifact keys");
    return this.commit(job, claimId, "state = 'ready', summary_key = ?", [output.summaryKey], "state = 'transcribed' AND transcript_key = ?", [output.transcriptKey]);
  }
  private async commit(job: MeetingJob, claimId: string, assignments: string, values: unknown[], predicate: string, predicateValues: unknown[] = []): Promise<boolean> {
    const result = await this.db.prepare(`UPDATE meeting_jobs SET ${assignments}
      WHERE ${IDENTITY} AND claim_id = ? AND lease_until > ? AND tombstoned = 0 AND ${LIVE} AND ${predicate}`)
      .bind(...values, ...this.identity(job), claimId, this.now(), ...predicateValues).run();
    return result.meta.changes === 1;
  }
  async release(job: MeetingJob, claimId: string): Promise<void> {
    await this.db.prepare(`UPDATE meeting_jobs SET claim_id = NULL, lease_until = NULL WHERE ${IDENTITY} AND claim_id = ?`)
      .bind(...this.identity(job), claimId).run();
  }
}
