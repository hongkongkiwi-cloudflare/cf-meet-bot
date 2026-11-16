import type { CaptureAttempt, IngestionDependencies } from "./ingestion-contract.ts";
import { CAPTURE_ATTEMPT_TTL_MS, MAX_CAPTURE_AUDIO_BYTES } from "./ingestion-contract.ts";
import { objectPrefix } from "./validation.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const encoder = new TextEncoder();
class AdmissionError extends Error {
  readonly status: number;
  constructor(status: number) { super("Capture admission failed"); this.status = status; }
}
export async function ingestionDeadline<T>(operation: Promise<T>, ms = 10_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([operation, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new AdmissionError(503)), ms);
    })]);
  } finally { clearTimeout(timer); }
}
function hex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), value => value.toString(16).padStart(2, "0")).join("");
}
export async function captureHash(value: string | Uint8Array): Promise<string> {
  return hex(await crypto.subtle.digest("SHA-256", typeof value === "string" ? encoder.encode(value) : Uint8Array.from(value)));
}
// Compare fixed-size digests rather than branching on the first mismatched byte.
export async function sameDigest(a: string, b: string): Promise<boolean> {
  const [left, right] = await Promise.all([captureHash(a), captureHash(b)]);
  let difference = 0;
  for (let i = 0; i < left.length; i++) difference |= left.charCodeAt(i) ^ right.charCodeAt(i);
  return difference === 0;
}
export async function captureToken(attempt: CaptureAttempt, signingKey: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", encoder.encode(signingKey), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, encoder.encode(JSON.stringify([
    attempt.organizationId, attempt.meetingId, attempt.generation, attempt.expiresAt, attempt.maxBytes,
  ]))));
}
function bearer(request: Request): string | null {
  const match = /^Bearer ([^\s]+)$/.exec(request.headers.get("Authorization") ?? "");
  return match?.[1] ?? null;
}
function configured(deps: IngestionDependencies): boolean {
  return typeof deps.adminToken === "string" && encoder.encode(deps.adminToken).length >= 32 &&
    typeof deps.signingKey === "string" && encoder.encode(deps.signingKey).length >= 32 &&
    deps.adminToken !== deps.signingKey && typeof deps.organizationId === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(deps.organizationId);
}
function requireLive(attempt: CaptureAttempt, runId: string, deps: IngestionDependencies): void {
  if (attempt.expiresAt <= deps.now()) throw new AdmissionError(410);
  if (!attempt.current || attempt.tombstoned || (!attempt.scheduleId && (attempt.organizationId !== deps.organizationId ||
      attempt.meetingId !== runId || attempt.generation !== 1)) || attempt.runId !== runId ||
      attempt.maxBytes !== MAX_CAPTURE_AUDIO_BYTES) throw new AdmissionError(409);
}
async function readBounded(request: Request, limit: number, deadlineMs = 60_000): Promise<Uint8Array> {
  const declared = request.headers.get("Content-Length");
  if (declared !== null && (!/^(0|[1-9][0-9]*)$/.test(declared) || !Number.isSafeInteger(Number(declared)))) throw new AdmissionError(400);
  if (declared !== null && Number(declared) > limit) throw new AdmissionError(413);
  const reader = request.body?.getReader();
  if (!reader) throw new AdmissionError(400);
  const chunks: Uint8Array[] = [];
  let size = 0;
  let stopped = false;
  try {
    await ingestionDeadline((async () => {
      while (!stopped) {
        const { done, value } = await reader.read();
        if (done || stopped) break;
        size += value.byteLength;
        if (size > limit) throw new AdmissionError(413);
        chunks.push(value);
      }
    })(), deadlineMs);
  } catch (error) {
    stopped = true;
    try { await ingestionDeadline(reader.cancel(), 1000); } catch { /* Cancellation must not extend the body deadline indefinitely. */ }
    throw error;
  } finally { reader.releaseLock(); }
  if (declared !== null && Number(declared) !== size) throw new AdmissionError(400);
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}
function validateWav(bytes: Uint8Array): void {
  if (bytes.byteLength <= 44 || (bytes.byteLength - 44) % 2 !== 0) throw new AdmissionError(400);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const text = (offset: number, value: string) => encoder.encode(value).every((byte, i) => bytes[offset + i] === byte);
  if (!text(0, "RIFF") || !text(8, "WAVEfmt ") || !text(36, "data") ||
      view.getUint32(4, true) !== bytes.byteLength - 8 || view.getUint32(16, true) !== 16 ||
      view.getUint16(20, true) !== 1 || view.getUint16(22, true) !== 1 || view.getUint32(24, true) !== 16000 ||
      view.getUint32(28, true) !== 32000 || view.getUint16(32, true) !== 2 || view.getUint16(34, true) !== 16 ||
      view.getUint32(40, true) !== bytes.byteLength - 44) throw new AdmissionError(400);
}
export async function handleIngestion(request: Request, deps: IngestionDependencies): Promise<Response> {
  try {
    const url = new URL(request.url);
    if (url.pathname === "/health" && !url.search) {
      return request.method === "GET" ? Response.json({ status: "ok", service: "delayed-processing" }) : new Response(null, { status: 405 });
    }
    const scoped = url.pathname === "/internal/capture-attempts/scoped";
    const register = scoped || url.pathname === "/internal/capture-attempts";
    const upload = /^\/internal\/capture-attempts\/([^/]+)\/audio$/.exec(url.pathname);
    if (!register && !upload) throw new AdmissionError(404);
    if (url.search) throw new AdmissionError(400);
    if (request.method !== (register ? "POST" : "PUT")) throw new AdmissionError(405);
    if (upload && !UUID.test(upload[1])) throw new AdmissionError(400);
    if (!configured(deps)) throw new AdmissionError(503);
    const token = bearer(request);
    if (register) {
      if (scoped && (!deps.schedulerToken || encoder.encode(deps.schedulerToken).length < 32 || deps.schedulerToken === deps.adminToken || deps.schedulerToken === deps.signingKey)) throw new AdmissionError(503);
      if (!token || !(await sameDigest(token, scoped ? deps.schedulerToken! : deps.adminToken!))) throw new AdmissionError(401);
      if (request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/json") throw new AdmissionError(415);
      let body: unknown;
      try { body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await readBounded(request, 1024, 15_000))); }
      catch (error) { if (error instanceof AdmissionError) throw error; throw new AdmissionError(400); }
      if (!body || typeof body !== "object" || Array.isArray(body) ||
          !("runId" in body) || typeof body.runId !== "string" || !UUID.test(body.runId)) throw new AdmissionError(400);
      const fields = body as Record<string, unknown>;
      if (Object.keys(fields).length !== (scoped ? 5 : 1)) throw new AdmissionError(400);
      const mapped = deps.repository.scheduledIdentity ? await ingestionDeadline(deps.repository.scheduledIdentity(body.runId)) : null;
      if (scoped && (!mapped || fields.organizationId !== mapped.organizationId || fields.meetingId !== mapped.meetingId ||
          fields.generation !== mapped.generation || fields.scheduleId !== mapped.scheduleId)) throw new AdmissionError(409);
      const attempt: CaptureAttempt = {
        runId: body.runId, ...(mapped ?? { organizationId: deps.organizationId!, meetingId: body.runId, generation: 1 }),
        tokenHash: "", expiresAt: mapped?.expiresAt ?? deps.now() + CAPTURE_ATTEMPT_TTL_MS, maxBytes: MAX_CAPTURE_AUDIO_BYTES,
        current: true, tombstoned: false,
      };
      attempt.tokenHash = await captureHash(await captureToken(attempt, deps.signingKey!));
      const stored = await ingestionDeadline(mapped
        ? deps.repository.registerScheduled!(attempt)
        : deps.repository.register(attempt));
      if (!stored) throw new AdmissionError(409);
      requireLive(stored, body.runId, deps);
      const issued = await captureToken(stored, deps.signingKey!);
      if (await captureHash(issued) !== stored.tokenHash) throw new AdmissionError(409);
      return Response.json({ runId: stored.runId, token: issued, uploadPath: `/internal/capture-attempts/${stored.runId}/audio`, expiresAt: stored.expiresAt }, { status: 201, headers: { "Cache-Control": "no-store" } });
    }
    if (!token || !/^[a-f0-9]{64}$/.test(token)) throw new AdmissionError(401);
    const attempt = await ingestionDeadline(deps.repository.authorize(upload![1], await captureHash(token)));
    if (!attempt) throw new AdmissionError(401);
    requireLive(attempt, upload![1], deps);
    if (request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== "audio/wav") throw new AdmissionError(415);
    const bytes = await readBounded(request, MAX_CAPTURE_AUDIO_BYTES);
    validateWav(bytes);
    const checksum = await captureHash(bytes);
    requireLive(attempt, upload![1], deps);
    const claim = await ingestionDeadline(deps.repository.claimUpload(attempt, checksum, deps.now()));
    if (claim.status !== "acquired" && claim.status !== "duplicate") {
      throw new AdmissionError(claim.status === "stale" && attempt.expiresAt <= deps.now() ? 410 : 409);
    }
    if (claim.status === "acquired") {
      try {
        await ingestionDeadline(deps.storage.put(`${objectPrefix(attempt)}audio`, { body: bytes, contentType: "audio/wav" }), 20_000);
        if (!await ingestionDeadline(deps.repository.completeUpload(attempt, claim.claimId, checksum, deps.now()))) {
          throw new AdmissionError(attempt.expiresAt <= deps.now() ? 410 : 409);
        }
      } finally {
        // A failed release must not hide the original admission/storage failure.
        try { await ingestionDeadline(deps.repository.releaseUpload(attempt, claim.claimId)); } catch { /* Lease expiry permits a same-checksum retry. */ }
      }
    }
    await ingestionDeadline(deps.outbox.dispatch(attempt.runId));
    return Response.json({ status: "accepted" }, { status: 202, headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    const status = error instanceof AdmissionError ? error.status : 503;
    return Response.json({ error: "Capture request failed" }, { status, headers: { "Cache-Control": "no-store" } });
  }
}
