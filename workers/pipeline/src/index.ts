import type { MeetingJob } from "./contracts.ts";
import { DEFAULT_SETTINGS, resolveSettings } from "../../app/src/security.ts";
import type { SummarySettings } from "../../app/src/security.ts";
import { processMeeting } from "./pipeline.ts";
import { DeepgramTranscriber, WorkersAiSummarizer } from "./providers.ts";
import type { AiBinding } from "./providers.ts";
import { D1JobRepository } from "./repository.ts";
import type { D1Binding } from "./repository.ts";
import { R2PrivateStorage } from "./storage.ts";
import type { R2Binding } from "./storage.ts";
import { validateJob } from "./validation.ts";
import { handleIngestion } from "./ingestion.ts";
import { D1IngestionRepository } from "./ingestion-repository.ts";
import type { IngestionD1Binding } from "./ingestion-repository.ts";
import { D1ProcessingOutbox } from "./outbox.ts";
import type { ProcessingQueue } from "./outbox.ts";
import { handleChunkIngestion } from "./chunk-ingestion.ts";
import { D1ChunkIngestionRepository } from "./chunk-repository.ts";
import { handleProcessingRetry } from "./processing-retry.ts";
import { D1InferenceQuota, QuotaExceededError } from "./quota.ts";

function validJob(job: MeetingJob): boolean {
  try { validateJob(job); return true; } catch { return false; }
}

interface Env { JOBS: D1Binding; ARTIFACTS: R2Binding; AI: AiBinding; DEEPGRAM_API_KEY: string }
interface IngestionEnv {
  JOBS: IngestionD1Binding; ARTIFACTS: R2Binding; PROCESSING_QUEUE: ProcessingQueue;
  INGEST_ADMIN_TOKEN?: string; INGEST_SIGNING_KEY?: string; INGEST_ORGANIZATION_ID?: string; INGEST_SCHEDULER_TOKEN?: string;
}
interface QueueMessage { body: MeetingJob; attempts: number; ack(): void; retry(options: { delaySeconds: number }): void }
interface QueueBatch { messages: QueueMessage[] }
export async function effectiveSummarySettings(db: D1Binding, job: MeetingJob): Promise<SummarySettings> {
  validateJob(job);
  const defaults = await db.prepare("SELECT model, prompt, language FROM organization_settings WHERE organization_id = ?").bind(job.organizationId).first<SummarySettings>();
  const row = await db.prepare("SELECT model, prompt, language FROM meeting_settings WHERE organization_id = ? AND meeting_id = ?")
    .bind(job.organizationId, job.meetingId).first<{ model: string | null; prompt: string | null; language: string | null }>();
  const override = row ? Object.fromEntries(Object.entries(row).filter(([, value]) => value !== null)) as Partial<SummarySettings> : null;
  return resolveSettings(defaults ?? DEFAULT_SETTINGS, override);
}
function fetch(request: Request): Response;
function fetch(request: Request, env: IngestionEnv): Promise<Response>;
function fetch(request: Request, env?: IngestionEnv): Response | Promise<Response> {
  // Preserve the static, binding-free health probe used by local processing checks.
  if (!env) {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health" && !url.search) return Response.json({ status: "ok", service: "delayed-processing" });
    return new Response("Not found", { status: 404 });
  }
  if (new URL(request.url).pathname === "/internal/processing-retry") {
    return handleProcessingRetry(request, {
      adminToken: env.INGEST_ADMIN_TOKEN, signingKey: env.INGEST_SIGNING_KEY, schedulerToken: env.INGEST_SCHEDULER_TOKEN,
      db: env.JOBS, queue: env.PROCESSING_QUEUE,
    });
  }
  if (new URL(request.url).pathname.startsWith("/internal/chunked-capture-attempts")) {
    return handleChunkIngestion(request, {
      adminToken: env.INGEST_ADMIN_TOKEN, signingKey: env.INGEST_SIGNING_KEY,
      organizationId: env.INGEST_ORGANIZATION_ID, now: Date.now,
      repository: new D1ChunkIngestionRepository(env.JOBS, () => crypto.randomUUID(), !!env.INGEST_SCHEDULER_TOKEN),
      storage: new R2PrivateStorage(env.ARTIFACTS), outbox: new D1ProcessingOutbox(env.JOBS, env.PROCESSING_QUEUE),
    });
  }
  return handleIngestion(request, {
    adminToken: env.INGEST_ADMIN_TOKEN, signingKey: env.INGEST_SIGNING_KEY, schedulerToken: env.INGEST_SCHEDULER_TOKEN,
    organizationId: env.INGEST_ORGANIZATION_ID, now: Date.now,
    repository: new D1IngestionRepository(env.JOBS, () => crypto.randomUUID(), !!env.INGEST_SCHEDULER_TOKEN), storage: new R2PrivateStorage(env.ARTIFACTS),
    outbox: new D1ProcessingOutbox(env.JOBS, env.PROCESSING_QUEUE),
  });
}
export default {
  fetch,
  async scheduled(_event: unknown, env: IngestionEnv): Promise<void> {
    await new D1ProcessingOutbox(env.JOBS, env.PROCESSING_QUEUE).dispatchPending();
  },
  async queue(batch: QueueBatch, env: Env): Promise<void> {
    for (const message of batch.messages) {
      const repository = new D1JobRepository(env.JOBS);
      try {
        const result = await processMeeting(message.body, {
          repository, storage: new R2PrivateStorage(env.ARTIFACTS), recoverArtifacts: true, quota: new D1InferenceQuota(env.JOBS),
          transcriber: new DeepgramTranscriber(env.DEEPGRAM_API_KEY), summarizer: new WorkersAiSummarizer(env.AI, await effectiveSummarySettings(env.JOBS, message.body)),
        });
        if (result.status === "skipped" && result.reason === "busy") {
          if (message.attempts >= 5) await repository.recordExhausted(message.body, message.attempts);
          message.retry({ delaySeconds: 300 });
        } else message.ack();
      } catch (error) {
        if (error instanceof QuotaExceededError) {
          // Quota exhaustion is terminal for this delivery; the user raises the limit or next month resets it, then retries.
          await repository.recordFailure(message.body, "usage_limit", Math.max(1, message.attempts));
          message.ack();
          continue;
        }
        // A failed ledger write rejects the batch instead of acknowledging an unrecorded failure.
        if (message.attempts >= 5 && validJob(message.body)) await repository.recordExhausted(message.body, message.attempts);
        // Queue max_retries forwards exhausted deliveries to the private DLQ.
        message.retry({ delaySeconds: Math.min(300, 30 * 2 ** Math.min(message.attempts, 4)) });
      }
    }
  },
};
