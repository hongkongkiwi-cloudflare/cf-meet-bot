import type { MeetingJob } from "./contracts.ts";
import type { IngestionD1Binding } from "./ingestion-repository.ts";
import { ingestionDeadline } from "./ingestion.ts";
import { validateJob } from "./validation.ts";

export interface ProcessingQueue { send(job: MeetingJob): Promise<void> }
interface OutboxRow { run_id: string; organization_id: string; meeting_id: string; generation: number }
const PENDING = `o.sent_at IS NULL
  AND NOT EXISTS (SELECT 1 FROM deleted_meetings d WHERE d.organization_id = o.organization_id AND d.meeting_id = o.meeting_id)
  AND EXISTS (SELECT 1 FROM capture_attempts c WHERE c.run_id = o.run_id AND c.accepted = 1
    AND c.current = 1 AND c.tombstoned = 0 AND c.organization_id = o.organization_id
    AND c.meeting_id = o.meeting_id AND c.generation = o.generation)
  AND EXISTS (SELECT 1 FROM meeting_heads h WHERE h.organization_id = o.organization_id
    AND h.meeting_id = o.meeting_id AND h.generation = o.generation AND h.tombstoned = 0)
  AND EXISTS (SELECT 1 FROM meeting_jobs j WHERE j.organization_id = o.organization_id
    AND j.meeting_id = o.meeting_id AND j.generation = o.generation AND j.tombstoned = 0)`;
export class D1ProcessingOutbox {
  private readonly db: IngestionD1Binding;
  private readonly queue: ProcessingQueue;
  private readonly now: () => number;
  constructor(db: IngestionD1Binding, queue: ProcessingQueue, now: () => number = Date.now) { this.db = db; this.queue = queue; this.now = now; }
  async dispatch(runId: string): Promise<void> {
    const row = await ingestionDeadline(this.db.prepare(`SELECT o.* FROM processing_outbox o WHERE o.run_id = ? AND ${PENDING}`)
      .bind(runId).first<OutboxRow>());
    if (!row) return;
    const job = { organizationId: row.organization_id, meetingId: row.meeting_id, generation: row.generation };
    validateJob(job);
    // Send first: a crash before marking may duplicate delivery, but cannot lose durable work.
    await ingestionDeadline(this.queue.send(job));
    await ingestionDeadline(this.db.prepare("UPDATE processing_outbox SET sent_at = ? WHERE run_id = ? AND sent_at IS NULL")
      .bind(this.now(), runId).run());
  }
  async dispatchPending(): Promise<void> {
    const { results } = await ingestionDeadline(this.db.prepare(`SELECT o.run_id FROM processing_outbox o WHERE ${PENDING}
      ORDER BY o.created_at, o.run_id LIMIT 10`).all<{ run_id: string }>());
    let failed = false;
    for (const row of results) {
      try { await this.dispatch(row.run_id); } catch { failed = true; }
    }
    if (failed) throw new Error("Processing dispatch unavailable");
  }
}
