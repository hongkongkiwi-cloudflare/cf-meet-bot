import type { CaptureEnvironment } from "./gateway.ts";
interface Env extends CaptureEnvironment { SCHEDULER_TOKEN?: string }
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export async function handleScheduledRequest(request: Request, env: Env): Promise<Response> {
  const fail = (status: number) => Response.json({ error: "Scheduled capture request failed" }, { status, headers: { "Cache-Control": "no-store" } });
  if (!env.SCHEDULER_TOKEN || new TextEncoder().encode(env.SCHEDULER_TOKEN).length < 32 || !env.CAPTURE_AUTH_TOKEN || env.SCHEDULER_TOKEN === env.CAPTURE_AUTH_TOKEN) return fail(503);
  const digest = async (text: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  const a = await digest(request.headers.get("Authorization") ?? ""), b = await digest(`Bearer ${env.SCHEDULER_TOKEN}`);
  let difference = 0; for (let i = 0; i < a.length; i++) difference |= a[i] ^ b[i];
  if (difference) return fail(401);
  const url = new URL(request.url);
  const match = /^\/internal\/schedules\/(start|stop|status|screenshot|operator-action|activate|finish)$/.exec(url.pathname);
  if (!match || url.search) return fail(404);
  if (request.method !== "POST") return fail(405);
  let body: Record<string, unknown>;
  try {
    const reader = request.body?.getReader(); if (!reader) return fail(400);
    const chunks: Uint8Array[] = []; let length = 0;
    try { while (true) { const item = await reader.read(); if (item.done) break; length += item.value.length; if (length > 4096) return fail(413); chunks.push(item.value); } }
    finally { await reader.cancel(); reader.releaseLock(); }
    const bytes = new Uint8Array(length); let offset = 0; for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
    body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (!body || typeof body !== "object" || Array.isArray(body) || typeof body.runId !== "string" || !UUID.test(body.runId) || body.runId === "00000000-0000-0000-0000-000000000000") return fail(400);
  } catch { return fail(400); }
  const action = match[1];
  const fields = action === "start" ? ["runId", "meetUrl", ...(body.config === undefined ? [] : ["config"])] : ["activate", "operator-action"].includes(action) ? ["runId", "input"] : ["runId"];
  if (Object.keys(body).some(key => !fields.includes(key)) || Object.keys(body).length !== fields.length) return fail(400);
  let path = `/${action}`, method = "POST", input: unknown;
  if (action === "start") {
    if (typeof body.meetUrl !== "string" || !/^https:\/\/meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}$/.test(body.meetUrl)) return fail(400);
    let config: { notes_enabled: boolean; live_enabled: boolean } | undefined;
    if (body.config !== undefined) {
      const modes = body.config as Record<string, unknown>;
      if (!modes || typeof modes !== "object" || Array.isArray(modes) || Object.keys(modes).length !== 2 ||
          typeof modes.notesEnabled !== "boolean" || typeof modes.liveEnabled !== "boolean" || (!modes.notesEnabled && !modes.liveEnabled)) return fail(400);
      config = { notes_enabled: modes.notesEnabled, live_enabled: modes.liveEnabled };
    }
    path = "/start-scheduled"; input = { run_id: body.runId, meet_url: body.meetUrl, consent_acknowledged: true, ...(config ? { config } : {}) };
  } else if (action === "stop") { path = "/stop-scheduled"; input = { run_id: body.runId }; }
  else if (action === "finish") { path = "/stop"; }
  else if (action === "status" || action === "screenshot") method = "GET";
  else input = body.input;
  try {
    const response = await env.CAPTURE_CONTAINER.getByName(`scheduled-${body.runId}`).fetch(new Request(`http://capture:8080${path}`, { method, headers: { Authorization: `Bearer ${env.CAPTURE_AUTH_TOKEN}`, "Content-Type": "application/json", "X-Capture-Scheduled": "1" }, ...(input !== undefined ? { body: JSON.stringify(input) } : {}) }));
    const headers = new Headers(response.headers); headers.set("Cache-Control", "no-store");
    return new Response(response.body, { status: response.status, headers });
  } catch { return fail(502); }
}
