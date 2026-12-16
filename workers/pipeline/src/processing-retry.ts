import type { MeetingJob } from "./contracts.ts";
import type { IngestionD1Binding } from "./ingestion-repository.ts";
import { sameDigest } from "./ingestion.ts";
import type { ProcessingQueue } from "./outbox.ts";
import { validateJob } from "./validation.ts";

export interface ProcessingRetryDependencies {
  adminToken?: string;
  signingKey?: string;
  schedulerToken?: string;
  db: IngestionD1Binding;
  queue: ProcessingQueue;
  now?: () => number;
}

const PATH = "/internal/processing-retry";
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const encoder = new TextEncoder();
const headers = { "Cache-Control": "no-store" };

function fail(status: number, error: string): Response {
  return Response.json({ error }, { status, headers });
}

function configured(deps: ProcessingRetryDependencies): boolean {
  const valid = (value: unknown): value is string => typeof value === "string" && encoder.encode(value).length >= 32;
  return valid(deps.schedulerToken) && valid(deps.adminToken) && valid(deps.signingKey) &&
    deps.schedulerToken !== deps.adminToken && deps.schedulerToken !== deps.signingKey && deps.adminToken !== deps.signingKey;
}

async function readJson(request: Request, limit: number): Promise<unknown> {
  const declared = request.headers.get("Content-Length");
  if (declared !== null && (!/^(0|[1-9][0-9]*)$/.test(declared) || !Number.isSafeInteger(Number(declared)) || Number(declared) > limit)) {
    throw new Error("invalid length");
  }
  const reader = request.body?.getReader();
  if (!reader) throw new Error("missing body");
  const chunks: Uint8Array[] = [];
  let size = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("deadline")), 10_000);
    });
    while (true) {
      const next = await Promise.race([reader.read(), deadline]);
      if (next.done) break;
      size += next.value.byteLength;
      if (size > limit) throw new Error("oversized");
      chunks.push(next.value);
    }
  } finally {
    clearTimeout(timer);
    try { await reader.cancel(); } catch { /* A failed cancel must not hide the body error. */ }
    reader.releaseLock();
  }
  if (declared !== null && Number(declared) !== size) throw new Error("length mismatch");
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
}

export async function retryFailedProcessing(job: MeetingJob, deps: Pick<ProcessingRetryDependencies, "db" | "queue" | "now">): Promise<"queued" | "unavailable"> {
  validateJob(job);
  const now = (deps.now ?? Date.now)();
  const eligible = await deps.db.prepare(`SELECT 1 AS present FROM processing_failures f
    JOIN meeting_jobs j ON j.organization_id = f.organization_id AND j.meeting_id = f.meeting_id AND j.generation = f.generation
    JOIN meeting_heads h ON h.organization_id = j.organization_id AND h.meeting_id = j.meeting_id AND h.generation = j.generation
    WHERE f.organization_id = ? AND f.meeting_id = ? AND f.generation = ?
      AND f.code IN ('processing_exhausted', 'usage_limit') AND j.tombstoned = 0 AND h.tombstoned = 0
      AND j.state IN ('pending', 'transcribed')
      AND (j.claim_id IS NULL OR j.lease_until <= ?)
      AND NOT EXISTS (SELECT 1 FROM deleted_meetings d WHERE d.organization_id = j.organization_id AND d.meeting_id = j.meeting_id)`)
    .bind(job.organizationId, job.meetingId, job.generation, now).first<{ present: number }>();
  if (!eligible) return "unavailable";
  // Send first: a lost response can duplicate a delivery, but the claim fence keeps processing idempotent.
  await deps.queue.send({ organizationId: job.organizationId, meetingId: job.meetingId, generation: job.generation });
  await deps.db.prepare(`DELETE FROM processing_failures
    WHERE organization_id = ? AND meeting_id = ? AND generation = ?
      AND EXISTS (SELECT 1 FROM meeting_jobs j JOIN meeting_heads h
        ON h.organization_id = j.organization_id AND h.meeting_id = j.meeting_id AND h.generation = j.generation
        WHERE j.organization_id = processing_failures.organization_id AND j.meeting_id = processing_failures.meeting_id
          AND j.generation = processing_failures.generation AND j.tombstoned = 0 AND h.tombstoned = 0
          AND NOT EXISTS (SELECT 1 FROM deleted_meetings d WHERE d.organization_id = j.organization_id AND d.meeting_id = j.meeting_id))`)
    .bind(job.organizationId, job.meetingId, job.generation).run();
  return "queued";
}

export async function handleProcessingRetry(request: Request, deps: ProcessingRetryDependencies): Promise<Response> {
  try {
    const url = new URL(request.url);
    if (url.pathname !== PATH) return fail(404, "not_found");
    if (url.search) return fail(400, "queries_not_supported");
    if (request.method !== "POST") return fail(405, "method_not_allowed");
    if (!configured(deps)) return fail(503, "processing_retry_unavailable");
    const bearer = /^Bearer ([^\s]+)$/.exec(request.headers.get("Authorization") ?? "")?.[1];
    if (!bearer || !await sameDigest(bearer, deps.schedulerToken!)) return fail(401, "unauthorized");
    if (request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/json") return fail(415, "use_application_json");
    let value: unknown;
    try { value = await readJson(request, 1024); }
    catch { return fail(400, "invalid_request"); }
    if (!value || typeof value !== "object" || Array.isArray(value)) return fail(400, "invalid_request");
    const body = value as Record<string, unknown>;
    if (Object.keys(body).length !== 3 || Object.keys(body).some(key => !["organizationId", "meetingId", "generation"].includes(key)) ||
        typeof body.organizationId !== "string" || !ID.test(body.organizationId) ||
        typeof body.meetingId !== "string" || !ID.test(body.meetingId) ||
        !Number.isSafeInteger(body.generation) || (body.generation as number) < 1) return fail(400, "invalid_request");
    const result = await retryFailedProcessing({ organizationId: body.organizationId, meetingId: body.meetingId, generation: body.generation as number },
      { db: deps.db, queue: deps.queue, now: deps.now });
    if (result === "unavailable") return fail(409, "processing_retry_not_available");
    return Response.json({ status: "queued" }, { status: 202, headers });
  } catch {
    return fail(503, "processing_retry_unavailable");
  }
}
