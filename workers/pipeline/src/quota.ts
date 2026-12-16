import type { MeetingJob } from "./contracts.ts";
import type { D1Binding } from "./repository.ts";
import { validateJob } from "./validation.ts";

export type InferenceQuotaKind = "transcription_seconds" | "summary_requests";
export type InferenceQuotaOutcome = "succeeded" | "unknown";

export interface InferenceQuota {
  // False means the monthly limit would be exceeded; the provider must not be called.
  reserve(job: MeetingJob, kind: InferenceQuotaKind, units: number): Promise<boolean>;
  settle(job: MeetingJob, kind: InferenceQuotaKind, outcome: InferenceQuotaOutcome): Promise<void>;
}

export class QuotaExceededError extends Error {
  constructor() {
    super("Usage limit exceeded");
    this.name = "QuotaExceededError";
  }
}

// Keep these in step with the product defaults in workers/app/src/operations.ts.
const DEFAULTS: Record<InferenceQuotaKind, number> = { transcription_seconds: 360000, summary_requests: 1000 };
const encoder = new TextEncoder();

async function operationId(job: MeetingJob, kind: InferenceQuotaKind): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(JSON.stringify(["inference-v1", kind, job.organizationId, job.meetingId, job.generation])));
  return `inference_${kind === "transcription_seconds" ? "transcription" : "summary"}_${Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("")}`;
}

export class D1InferenceQuota implements InferenceQuota {
  private readonly db: D1Binding;
  private readonly now: () => number;
  constructor(db: D1Binding, now: () => number = Date.now) { this.db = db; this.now = now; }

  async reserve(job: MeetingJob, kind: InferenceQuotaKind, units: number): Promise<boolean> {
    validateJob(job);
    if (!Object.hasOwn(DEFAULTS, kind) || !Number.isSafeInteger(units) || units <= 0) throw new Error("Invalid inference usage reservation");
    const unmanaged = await this.db.prepare("SELECT 1 AS present FROM organizations WHERE id = ?").bind(job.organizationId).first<{ present: number }>();
    // Administrative ingestion can target an organization that has no product workspace yet.
    if (!unmanaged) return true;
    const id = await operationId(job, kind);
    const month = new Date(this.now()).toISOString().slice(0, 7);
    const existing = await this.db.prepare("SELECT kind, units, status FROM usage_operations WHERE organization_id = ? AND operation_id = ?")
      .bind(job.organizationId, id).first<{ kind: InferenceQuotaKind; units: number; status: string }>();
    if (existing) {
      if (existing.kind !== kind || existing.units !== units) throw new Error("Inference usage identity conflicts with existing reservation");
      return true;
    }
    const inserted = await this.db.prepare(`INSERT INTO usage_operations (organization_id, operation_id, actor_user_id, month, kind, units, status)
      SELECT ?, ?, NULL, ?, ?, ?, 'reserved'
      WHERE ? + COALESCE((SELECT SUM(units) FROM usage_operations WHERE organization_id = ? AND month = ? AND kind = ? AND status != 'released'), 0)
        <= COALESCE((SELECT CASE ? WHEN 'transcription_seconds' THEN transcription_seconds WHEN 'summary_requests' THEN summary_requests END FROM usage_limits WHERE organization_id = ?), ?)
      ON CONFLICT (organization_id, operation_id) DO NOTHING RETURNING operation_id`)
      .bind(job.organizationId, id, month, kind, units, units, job.organizationId, month, kind, kind, job.organizationId, DEFAULTS[kind]).first<{ operation_id: string }>();
    if (inserted) return true;
    const raced = await this.db.prepare("SELECT kind, units FROM usage_operations WHERE organization_id = ? AND operation_id = ?")
      .bind(job.organizationId, id).first<{ kind: InferenceQuotaKind; units: number }>();
    if (raced) {
      if (raced.kind !== kind || raced.units !== units) throw new Error("Inference usage identity conflicts with existing reservation");
      return true;
    }
    return false;
  }

  async settle(job: MeetingJob, kind: InferenceQuotaKind, outcome: InferenceQuotaOutcome): Promise<void> {
    validateJob(job);
    if (!Object.hasOwn(DEFAULTS, kind) || !["succeeded", "unknown"].includes(outcome)) throw new Error("Invalid inference usage settlement");
    const id = await operationId(job, kind);
    await this.db.prepare("UPDATE usage_operations SET status = ? WHERE organization_id = ? AND operation_id = ? AND status = 'reserved'")
      .bind(outcome, job.organizationId, id).run();
  }
}
