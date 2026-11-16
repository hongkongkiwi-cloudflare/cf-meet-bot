import { audioChunkKey, validateAudioManifest } from "./audio-manifest.ts";
import type { AudioManifestV1 } from "./audio-manifest.ts";
import type { MeetingJob, PrivateStorage } from "./contracts.ts";
import { captureHash, ingestionDeadline, sameDigest } from "./ingestion.ts";
import { objectPrefix, validateJob } from "./validation.ts";

export interface ChunkCaptureAttempt extends MeetingJob {
  runId: string;
  scheduleId?: string;
  tokenHash: string;
  expiresAt: number;
  maxChunkBytes: number;
  maxTotalSamples: number;
  maxChunks: number;
  current: boolean;
  tombstoned: boolean;
}

export type ChunkReceipt = AudioManifestV1["chunks"][number];
export type ChunkClaim =
  | { status: "acquired"; claimId: string }
  | { status: "duplicate" | "conflict" | "stale" | "busy" };

export interface ChunkIngestionRepository {
  // Return the immutable existing attempt on retry; never renew expiry or resurrect a revoked run.
  register(attempt: ChunkCaptureAttempt): Promise<ChunkCaptureAttempt | null>;
  authorize(runId: string, tokenHash: string): Promise<ChunkCaptureAttempt | null>;
  scheduledIdentity?(runId: string): Promise<(MeetingJob & { scheduleId: string; expiresAt: number }) | null>;
  // Claims pin receipt metadata and exclusively fence liveness, expiry and scheduled consent.
  claimChunk(attempt: ChunkCaptureAttempt, receipt: ChunkReceipt, now: number): Promise<ChunkClaim>;
  completeChunk(attempt: ChunkCaptureAttempt, claimId: string, receipt: ChunkReceipt, now: number): Promise<boolean>;
  release(attempt: ChunkCaptureAttempt, claimId: string): Promise<void>;
  // Match every persisted receipt and pin the immutable manifest under an exclusive parent claim.
  claimManifest(attempt: ChunkCaptureAttempt, manifest: AudioManifestV1, now: number): Promise<ChunkClaim>;
  // Revalidate the claim and all fences before atomically accepting the manifest and creating durable work.
  completeManifest(attempt: ChunkCaptureAttempt, claimId: string, manifest: AudioManifestV1, now: number): Promise<boolean>;
  // Tombstone immediately while preserving an active lease for deletion to wait on.
  revoke(attempt: ChunkCaptureAttempt, now: number): Promise<boolean>;
  authorizeRevoked?(runId: string, tokenHash: string, now: number): Promise<ChunkCaptureAttempt | null>;
}

export interface ChunkIngestionDependencies {
  adminToken: string | undefined;
  signingKey: string | undefined;
  organizationId: string | undefined;
  repository: ChunkIngestionRepository;
  storage: Pick<PrivateStorage, "put">;
  outbox: { dispatch(runId: string): Promise<void> };
  now(): number;
}

const BASE = "/internal/chunked-capture-attempts";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const MAX_BYTES = 20_971_520;
const MAX_SAMPLES = 172_800_000;
const MAX_CHUNKS = 18;
const TTL = 24 * 60 * 60 * 1000;
const encoder = new TextEncoder();

class AdmissionError extends Error {
  readonly status: number;
  constructor(status: number) { super("Capture admission failed"); this.status = status; }
}

function configured(deps: ChunkIngestionDependencies): boolean {
  return typeof deps.adminToken === "string" && encoder.encode(deps.adminToken).length >= 32 &&
    typeof deps.signingKey === "string" && encoder.encode(deps.signingKey).length >= 32 &&
    deps.adminToken !== deps.signingKey && typeof deps.organizationId === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(deps.organizationId);
}

async function tokenFor(attempt: ChunkCaptureAttempt, key: string): Promise<string> {
  const imported = await crypto.subtle.importKey("raw", encoder.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", imported, encoder.encode(JSON.stringify([
    "chunked-v1", attempt.organizationId, attempt.meetingId, attempt.generation, attempt.runId,
    attempt.expiresAt, MAX_BYTES, MAX_SAMPLES, MAX_CHUNKS,
  ])));
  return Array.from(new Uint8Array(signature), byte => byte.toString(16).padStart(2, "0")).join("");
}

function requireLive(attempt: ChunkCaptureAttempt, runId: string, deps: ChunkIngestionDependencies): void {
  if (attempt.expiresAt <= deps.now()) throw new AdmissionError(410);
  try { validateJob(attempt); } catch { throw new AdmissionError(409); }
  if (!Number.isSafeInteger(attempt.expiresAt) || !attempt.current || attempt.tombstoned || attempt.runId !== runId ||
      (!attempt.scheduleId && (attempt.organizationId !== deps.organizationId || attempt.meetingId !== runId || attempt.generation !== 1)) ||
      attempt.maxChunkBytes !== MAX_BYTES || attempt.maxTotalSamples !== MAX_SAMPLES || attempt.maxChunks !== MAX_CHUNKS) {
    throw new AdmissionError(409);
  }
}

async function revalidate(attempt: ChunkCaptureAttempt, deps: ChunkIngestionDependencies): Promise<void> {
  requireLive(attempt, attempt.runId, deps);
  const current = await ingestionDeadline(deps.repository.authorize(attempt.runId, attempt.tokenHash));
  if (!current) throw new AdmissionError(attempt.expiresAt <= deps.now() ? 410 : 409);
  requireLive(current, attempt.runId, deps);
  if (current.tokenHash !== attempt.tokenHash || current.organizationId !== attempt.organizationId ||
      current.meetingId !== attempt.meetingId || current.generation !== attempt.generation ||
      current.scheduleId !== attempt.scheduleId || current.expiresAt !== attempt.expiresAt) throw new AdmissionError(409);
}

function integer(value: string | null): number {
  if (value === null || !/^(0|[1-9][0-9]*)$/.test(value) || !Number.isSafeInteger(Number(value))) throw new AdmissionError(400);
  return Number(value);
}

async function readBounded(request: Request, limit: number, deadlineMs = 60_000): Promise<Uint8Array> {
  const declared = request.headers.get("Content-Length");
  const length = declared === null ? null : integer(declared);
  if (length !== null && length > limit) throw new AdmissionError(413);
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
    try { await ingestionDeadline(reader.cancel(), 1000); } catch { /* Cancellation must not extend the deadline. */ }
    throw error;
  } finally { reader.releaseLock(); }
  if (length !== null && length !== size) throw new AdmissionError(400);
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}

async function readJson(request: Request, limit: number): Promise<unknown> {
  const bytes = await readBounded(request, limit, 15_000);
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { throw new AdmissionError(400); }
}

function media(request: Request, expected: string): void {
  if (request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== expected) throw new AdmissionError(415);
}

function wavSamples(bytes: Uint8Array): number {
  if (bytes.byteLength <= 44 || (bytes.byteLength - 44) % 2 !== 0) throw new AdmissionError(400);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const text = (offset: number, value: string) => encoder.encode(value).every((byte, i) => bytes[offset + i] === byte);
  if (!text(0, "RIFF") || !text(8, "WAVEfmt ") || !text(36, "data") ||
      view.getUint32(4, true) !== bytes.byteLength - 8 || view.getUint32(16, true) !== 16 ||
      view.getUint16(20, true) !== 1 || view.getUint16(22, true) !== 1 || view.getUint32(24, true) !== 16000 ||
      view.getUint32(28, true) !== 32000 || view.getUint16(32, true) !== 2 || view.getUint16(34, true) !== 16 ||
      view.getUint32(40, true) !== bytes.byteLength - 44) throw new AdmissionError(400);
  return (bytes.byteLength - 44) / 2;
}

function claimStatus(claim: ChunkClaim, attempt: ChunkCaptureAttempt, deps: ChunkIngestionDependencies): void {
  if (claim.status !== "acquired" && claim.status !== "duplicate") {
    throw new AdmissionError(claim.status === "stale" && attempt.expiresAt <= deps.now() ? 410 : 409);
  }
}

export async function handleChunkIngestion(request: Request, deps: ChunkIngestionDependencies): Promise<Response> {
  try {
    const url = new URL(request.url);
    const register = url.pathname === BASE;
    const match = /^\/internal\/chunked-capture-attempts\/([^/]+)(?:\/(chunks\/[^/]+|complete))?$/.exec(url.pathname);
    if (!register && !match) throw new AdmissionError(404);
    if (url.search) throw new AdmissionError(400);
    const part = match?.[2];
    if (request.method !== (register || part === "complete" ? "POST" : part ? "PUT" : "DELETE")) throw new AdmissionError(405);
    if (match && !UUID.test(match[1])) throw new AdmissionError(400);
    if (!configured(deps)) throw new AdmissionError(503);
    const token = /^Bearer ([^\s]+)$/.exec(request.headers.get("Authorization") ?? "")?.[1];
    if (register) {
      if (!token || !(await sameDigest(token, deps.adminToken!))) throw new AdmissionError(401);
      media(request, "application/json");
      const body = await readJson(request, 1024);
      if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length !== 1 ||
          !("runId" in body) || typeof body.runId !== "string" || !UUID.test(body.runId)) throw new AdmissionError(400);
      const mapped = deps.repository.scheduledIdentity ? await ingestionDeadline(deps.repository.scheduledIdentity(body.runId)) : null;
      const attempt: ChunkCaptureAttempt = {
        runId: body.runId, ...(mapped ?? { organizationId: deps.organizationId!, meetingId: body.runId, generation: 1 }),
        tokenHash: "", expiresAt: mapped?.expiresAt ?? deps.now() + TTL,
        maxChunkBytes: MAX_BYTES, maxTotalSamples: MAX_SAMPLES, maxChunks: MAX_CHUNKS, current: true, tombstoned: false,
      };
      requireLive(attempt, body.runId, deps);
      attempt.tokenHash = await captureHash(await tokenFor(attempt, deps.signingKey!));
      const stored = await ingestionDeadline(deps.repository.register(attempt));
      if (!stored) throw new AdmissionError(409);
      requireLive(stored, body.runId, deps);
      const issued = await tokenFor(stored, deps.signingKey!);
      if (await captureHash(issued) !== stored.tokenHash) throw new AdmissionError(409);
      await revalidate(stored, deps);
      return Response.json({ runId: stored.runId, token: issued, uploadPath: `${BASE}/${stored.runId}`, expiresAt: stored.expiresAt },
        { status: 201, headers: { "Cache-Control": "no-store" } });
    }
    if (!token || !SHA256.test(token)) throw new AdmissionError(401);
    const tokenHash = await captureHash(token);
    const attempt = await ingestionDeadline(deps.repository.authorize(match![1], tokenHash));
    if (!attempt && !part && deps.repository.authorizeRevoked) {
      const retired = await ingestionDeadline(deps.repository.authorizeRevoked(match![1], tokenHash, deps.now()));
      if (retired && retired.expiresAt > deps.now() && retired.tokenHash === tokenHash &&
          await sameDigest(await tokenFor(retired, deps.signingKey!), token)) {
        return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
      }
    }
    if (!attempt) throw new AdmissionError(401);
    requireLive(attempt, match![1], deps);
    if (attempt.tokenHash !== tokenHash || !(await sameDigest(await tokenFor(attempt, deps.signingKey!), token))) throw new AdmissionError(409);
    requireLive(attempt, match![1], deps);
    if (!part) {
      if (!await ingestionDeadline(deps.repository.revoke(attempt, deps.now()))) throw new AdmissionError(attempt.expiresAt <= deps.now() ? 410 : 409);
      return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
    }
    if (part.startsWith("chunks/")) {
      const seq = integer(part.slice(7));
      const startSample = integer(request.headers.get("X-Capture-Start-Sample"));
      const checksum = request.headers.get("X-Capture-SHA256");
      if (seq >= MAX_CHUNKS || startSample >= MAX_SAMPLES || !checksum || !SHA256.test(checksum)) throw new AdmissionError(400);
      media(request, "audio/wav");
      const bytes = await readBounded(request, MAX_BYTES);
      const sampleCount = wavSamples(bytes);
      if (startSample + sampleCount > MAX_SAMPLES || await captureHash(bytes) !== checksum) throw new AdmissionError(400);
      await revalidate(attempt, deps);
      const receipt: ChunkReceipt = { seq, startSample, sampleCount, wavBytes: bytes.byteLength, sha256: checksum };
      const claim = await ingestionDeadline(deps.repository.claimChunk(attempt, receipt, deps.now()));
      claimStatus(claim, attempt, deps);
      if (claim.status === "acquired") {
        try {
          await revalidate(attempt, deps);
          await ingestionDeadline(deps.storage.put(audioChunkKey(attempt, seq), { body: bytes, contentType: "audio/wav" }), 20_000);
          await revalidate(attempt, deps);
          if (!await ingestionDeadline(deps.repository.completeChunk(attempt, claim.claimId, receipt, deps.now()))) {
            throw new AdmissionError(attempt.expiresAt <= deps.now() ? 410 : 409);
          }
        } finally {
          try { await ingestionDeadline(deps.repository.release(attempt, claim.claimId)); } catch { /* Lease expiry permits retry. */ }
        }
      } else { await revalidate(attempt, deps); }
    } else {
      media(request, "application/json");
      const body = await readJson(request, 65_536);
      let manifest: AudioManifestV1;
      try { manifest = validateAudioManifest(body); } catch { throw new AdmissionError(400); }
      if (manifest.runId !== attempt.runId) throw new AdmissionError(400);
      await revalidate(attempt, deps);
      const claim = await ingestionDeadline(deps.repository.claimManifest(attempt, manifest, deps.now()));
      claimStatus(claim, attempt, deps);
      if (claim.status === "acquired") {
        try {
          await revalidate(attempt, deps);
          await ingestionDeadline(deps.storage.put(`${objectPrefix(attempt)}audio/manifest.json`, {
            body: encoder.encode(JSON.stringify(manifest)), contentType: "application/json",
          }), 20_000);
          await revalidate(attempt, deps);
          if (!await ingestionDeadline(deps.repository.completeManifest(attempt, claim.claimId, manifest, deps.now()))) {
            throw new AdmissionError(attempt.expiresAt <= deps.now() ? 410 : 409);
          }
        } finally {
          try { await ingestionDeadline(deps.repository.release(attempt, claim.claimId)); } catch { /* Lease expiry permits retry. */ }
        }
      }
      await revalidate(attempt, deps);
      await ingestionDeadline(deps.outbox.dispatch(attempt.runId));
    }
    return Response.json({ status: "accepted" }, { status: 202, headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    const status = error instanceof AdmissionError ? error.status : 503;
    return Response.json({ error: "Capture request failed" }, { status, headers: { "Cache-Control": "no-store" } });
  }
}
