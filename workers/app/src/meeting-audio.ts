import type { AuthSession } from "./auth.ts";
import { HttpError } from "./runtime.ts";
import type { Database } from "./runtime.ts";
import { validateAudioManifest } from "../../pipeline/src/audio-manifest.ts";

export type AudioRange = { offset: number; length?: number } | { suffix: number };
export interface AudioObject {
  size: number;
  body: ReadableStream<Uint8Array>;
  range?: { offset: number; length: number };
  arrayBuffer(): Promise<ArrayBuffer>;
}
export interface AudioStorage {
  get(key: string, options?: { range?: AudioRange }): Promise<AudioObject | null>;
}
export interface AudioEnv {
  JOBS: Database;
  ARTIFACTS: AudioStorage;
}

const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const DAY = 86_400_000;
const privateHeaders = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
type AudioJob = { generation: number; audio_key: string; audio_deleted_at: number | null; expiry: number };

async function currentJob(env: AudioEnv, auth: AuthSession, meetingId: string, generation?: number): Promise<AudioJob> {
  const member = await env.JOBS.prepare("SELECT role FROM memberships WHERE organization_id = ? AND user_id = ?")
    .bind(auth.organizationId, auth.userId).first<{ role: string }>();
  if (!member || !["owner", "admin", "member"].includes(member.role)) throw new HttpError(403, "Current workspace membership required");
  const job = await env.JOBS.prepare(`SELECT j.generation, j.audio_key, j.audio_deleted_at,
    COALESCE(j.audio_expires_at, j.created_at + COALESCE(p.audio_days, 7) * ?) AS expiry
    FROM meeting_heads h JOIN meeting_jobs j ON j.organization_id = h.organization_id AND j.meeting_id = h.meeting_id AND j.generation = h.generation
    LEFT JOIN retention_policies p ON p.organization_id = h.organization_id
    WHERE h.organization_id = ? AND h.meeting_id = ? AND h.tombstoned = 0 AND j.tombstoned = 0 AND j.state = 'ready'
      AND NOT EXISTS (SELECT 1 FROM deleted_meetings d WHERE d.organization_id = h.organization_id AND d.meeting_id = h.meeting_id)
      AND NOT EXISTS (SELECT 1 FROM calendar_events e WHERE e.organization_id = h.organization_id AND e.id = h.meeting_id AND e.status = 'out_of_window')`)
    .bind(DAY, auth.organizationId, meetingId).first<AudioJob>();
  if (!job || (generation !== undefined && job.generation !== generation)) throw new HttpError(404, "Meeting not found");
  if (job.audio_deleted_at !== null || job.expiry <= Date.now()) throw new HttpError(410, "Audio expired");
  return job;
}

async function checkedGet(env: AudioEnv, auth: AuthSession, meetingId: string, job: AudioJob, key: string, range?: AudioRange): Promise<AudioObject | null> {
  const object = await env.ARTIFACTS.get(key, range ? { range } : undefined);
  try {
    const current = await currentJob(env, auth, meetingId, job.generation);
    if (current.audio_key !== job.audio_key) throw new HttpError(404, "Meeting not found");
  } catch (error) {
    if (object) await object.body.cancel().catch(() => {});
    throw error;
  }
  return object;
}

function boundedBody(body: ReadableStream<Uint8Array>, length: number): ReadableStream<Uint8Array> {
  let remaining = length;
  return body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      if (chunk.byteLength > remaining) throw new Error("Audio body exceeds declared length");
      remaining -= chunk.byteLength;
      controller.enqueue(chunk);
    },
    flush() { if (remaining !== 0) throw new Error("Audio body shorter than declared length"); },
  }));
}

function parseRange(value: string, size: number): { offset: number; length: number } | null {
  const match = /^bytes=(\d*)-(\d*)$/.exec(value);
  if (!match || (!match[1] && !match[2]) || size === 0) return null;
  const start = match[1] ? Number(match[1]) : null, end = match[2] ? Number(match[2]) : null;
  if ((start !== null && !Number.isSafeInteger(start)) || (end !== null && !Number.isSafeInteger(end))) return null;
  if (start === null) {
    if (!end) return null;
    const length = Math.min(end, size);
    return { offset: size - length, length };
  }
  if (start >= size || (end !== null && end < start)) return null;
  return { offset: start, length: Math.min(end === null ? size - 1 : end, size - 1) - start + 1 };
}

export async function serveMeetingAudio(env: AudioEnv, auth: AuthSession, meetingId: string, request: Request): Promise<Response> {
  if (request.method !== "GET") throw new HttpError(405, "Method not allowed");
  if (!ID.test(meetingId) || !ID.test(auth.organizationId)) throw new HttpError(404, "Meeting not found");
  const url = new URL(request.url);
  if (url.pathname !== `/api/meetings/${meetingId}/audio`) throw new HttpError(404, "Meeting not found");
  const params = url.searchParams;
  const parts = params.getAll("part");
  if ([...params.keys()].some(key => key !== "part") || parts.length > 1 ||
      (parts.length && (!/^(0|[1-9]\d*)$/.test(parts[0]) || Number(parts[0]) > 17))) throw new HttpError(400, "Invalid audio selector");
  const job = await currentJob(env, auth, meetingId);
  if (!Number.isSafeInteger(job.generation) || job.generation < 1) throw new HttpError(404, "Meeting not found");
  const base = `organizations/${auth.organizationId}/meetings/${meetingId}/generations/${job.generation}/audio`;
  if (job.audio_key !== base && job.audio_key !== `${base}/manifest.json`) throw new HttpError(404, "Audio not found");
  let key = base;
  let expectedSize: number | undefined;
  if (job.audio_key !== base) {
    const object = await checkedGet(env, auth, meetingId, job, `${base}/manifest.json`);
    if (!object) throw new HttpError(404, "Audio not found");
    if (!Number.isSafeInteger(object.size) || object.size < 0 || object.size > 65_536) {
      await object.body.cancel();
      throw new HttpError(404, "Audio not found");
    }
    let manifest: ReturnType<typeof validateAudioManifest>;
    try {
      const bytes = await new Response(boundedBody(object.body, object.size)).arrayBuffer();
      manifest = validateAudioManifest(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
    } catch { throw new HttpError(404, "Audio not found"); }
    const current = await currentJob(env, auth, meetingId, job.generation);
    if (current.audio_key !== job.audio_key) throw new HttpError(404, "Meeting not found");
    if (!parts.length) return Response.json({
      format: manifest.format, totalSamples: manifest.totalSamples,
      parts: manifest.chunks.map(chunk => ({ seq: chunk.seq, startSample: chunk.startSample, sampleCount: chunk.sampleCount,
        url: `/api/meetings/${meetingId}/audio?part=${chunk.seq}` })),
    }, { headers: privateHeaders });
    const chunk = manifest.chunks[Number(parts[0])];
    if (!chunk) throw new HttpError(404, "Audio not found");
    key = `${base}/chunks/${chunk.seq}.wav`;
    expectedSize = chunk.wavBytes;
  } else if (parts.length) throw new HttpError(400, "Invalid audio selector");

  let object = await checkedGet(env, auth, meetingId, job, key);
  if (!object) throw new HttpError(404, "Audio not found");
  const size = object.size;
  if (!Number.isSafeInteger(size) || size < 0 || size > 20 * 1024 * 1024 || (expectedSize !== undefined && size !== expectedSize)) {
    await object.body.cancel();
    throw new HttpError(404, "Audio not found");
  }
  const rangeHeader = request.headers.get("Range");
  let selection: { offset: number; length: number } | null = null;
  if (rangeHeader !== null) {
    selection = parseRange(rangeHeader, size);
    await object.body.cancel();
    if (!selection) return new Response(null, { status: 416, headers: { ...privateHeaders, "Accept-Ranges": "bytes", "Content-Range": `bytes */${size}` } });
    object = await checkedGet(env, auth, meetingId, job, key, selection);
    if (!object) throw new HttpError(404, "Audio not found");
    if (object.size !== size || object.range?.offset !== selection.offset || object.range?.length !== selection.length) {
      await object.body.cancel();
      throw new HttpError(404, "Audio not found");
    }
  }
  const length = selection?.length ?? size;
  const headers: Record<string, string> = { ...privateHeaders, "Content-Type": "audio/wav", "Accept-Ranges": "bytes",
    "Content-Length": String(length), "Content-Disposition": `attachment; filename="${meetingId}.wav"` };
  if (selection) headers["Content-Range"] = `bytes ${selection.offset}-${selection.offset + length - 1}/${size}`;
  return new Response(boundedBody(object.body, length), { status: selection ? 206 : 200, headers });
}
