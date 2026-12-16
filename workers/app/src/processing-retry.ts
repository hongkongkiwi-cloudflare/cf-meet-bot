import { getMeeting } from "./meetings.ts";
import { boundedJson, HttpError } from "./runtime.ts";
import type { Env } from "./runtime.ts";

export async function retryProcessing(env: Env, org: string, meetingId: string): Promise<{ status: "queued" }> {
  if (!env.CAPTURE_PIPELINE || !env.INGEST_SCHEDULER_TOKEN || new TextEncoder().encode(env.INGEST_SCHEDULER_TOKEN).length < 32) {
    throw new HttpError(503, "Processing retry is not configured");
  }
  const meeting = await getMeeting(env, org, meetingId);
  let response: Response;
  try {
    response = await env.CAPTURE_PIPELINE.fetch(new Request("https://pipeline.internal/internal/processing-retry", {
      method: "POST", redirect: "manual",
      headers: { Authorization: `Bearer ${env.INGEST_SCHEDULER_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ organizationId: org, meetingId: meeting.id, generation: meeting.generation }),
      signal: AbortSignal.timeout(15_000),
    }));
  } catch { throw new HttpError(502, "Processing service unavailable"); }
  if (response.status === 202) {
    let body: unknown;
    try { body = await boundedJson(response, 1024); } catch { throw new HttpError(502, "Invalid processing retry response"); }
    const status = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>).status : undefined;
    if (status !== "queued") throw new HttpError(502, "Invalid processing retry response");
    return { status: "queued" };
  }
  try { await response.body?.cancel(); } catch { /* The terminal status is the useful outcome. */ }
  if (response.status === 404) throw new HttpError(404, "Meeting not found");
  if (response.status === 409) throw new HttpError(409, "Processing retry is not available for this meeting");
  throw new HttpError(502, "Processing retry could not be queued");
}
