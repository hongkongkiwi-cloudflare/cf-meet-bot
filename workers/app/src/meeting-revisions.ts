import type { AuthSession } from "./auth.ts";
import { hash, HttpError, object } from "./runtime.ts";
import type { Database } from "./runtime.ts";
import { R2PrivateStorage } from "../../pipeline/src/storage.ts";
import type { R2Binding } from "../../pipeline/src/storage.ts";
import { WorkersAiSummarizer } from "../../pipeline/src/providers.ts";
import type { AiBinding } from "../../pipeline/src/providers.ts";
import { effectiveSummarySettings } from "../../pipeline/src/index.ts";
import { objectPrefix, validateSummary, validateTranscript } from "../../pipeline/src/validation.ts";
import type { Transcript, Summary } from "../../pipeline/src/contracts.ts";

export interface ReadRevisionEnv { JOBS: Database; ARTIFACTS: Pick<R2Binding, "get"> }
type RevisionReader = Pick<AuthSession, "userId" | "organizationId">;
export interface RevisionEnv { JOBS: Database; ARTIFACTS: R2Binding; AI: AiBinding }
export interface RevisionRequest {
  expectedGeneration: number;
  expectedRevision: number;
  edits?: Array<{ segmentId: string; text?: string; speaker?: string | null }>;
  regenerateSummary: boolean;
  idempotencyKey: string;
}
interface Snapshot { role: string; generation: number | null; revision: number; transcript_key: string | null; summary_key: string | null }
interface RevisionRow { revision: number; expected_revision: number; payload_digest: string; status: "pending" | "ready"; claim_id: string | null; lease_until: number | null }
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const MAX_BYTES = 2 * 1024 * 1024;
const LIVE = `SELECT 1 FROM meeting_heads h JOIN meeting_jobs j
  ON j.organization_id = h.organization_id AND j.meeting_id = h.meeting_id AND j.generation = h.generation
  JOIN memberships m ON m.organization_id = h.organization_id
  WHERE h.organization_id = ? AND h.meeting_id = ? AND h.generation = ?
    AND h.tombstoned = 0 AND j.tombstoned = 0 AND j.state = 'ready'
    AND m.user_id = ? AND m.role IN ('owner', 'admin')
    AND NOT EXISTS (SELECT 1 FROM deleted_meetings d WHERE d.organization_id = h.organization_id AND d.meeting_id = h.meeting_id)
    AND NOT EXISTS (SELECT 1 FROM calendar_events e WHERE e.organization_id = h.organization_id AND e.id = h.meeting_id AND e.status = 'out_of_window')`;

async function snapshot(env: ReadRevisionEnv, auth: RevisionReader, meetingId: string, mutate = false): Promise<Snapshot | null> {
  const row = await env.JOBS.prepare(`SELECT m.role, j.generation, COALESCE(r.revision, 0) AS revision, j.transcript_key, j.summary_key
    FROM memberships m LEFT JOIN meeting_heads h ON h.organization_id = m.organization_id AND h.meeting_id = ? AND h.tombstoned = 0
      AND NOT EXISTS (SELECT 1 FROM deleted_meetings d WHERE d.organization_id = h.organization_id AND d.meeting_id = h.meeting_id)
      AND NOT EXISTS (SELECT 1 FROM calendar_events e WHERE e.organization_id = h.organization_id AND e.id = h.meeting_id AND e.status = 'out_of_window')
    LEFT JOIN meeting_jobs j ON j.organization_id = h.organization_id AND j.meeting_id = h.meeting_id AND j.generation = h.generation AND j.tombstoned = 0 AND j.state = 'ready'
    LEFT JOIN meeting_revision_heads r ON r.organization_id = j.organization_id AND r.meeting_id = j.meeting_id AND r.generation = j.generation
    WHERE m.organization_id = ? AND m.user_id = ?`).bind(meetingId, auth.organizationId, auth.userId).first<Snapshot>();
  if (!row || !(mutate ? ["owner", "admin"] : ["owner", "admin", "member"]).includes(row.role)) throw new HttpError(403, "Current workspace membership required");
  return row.generation === null ? null : row;
}
function prefix(auth: RevisionReader, meetingId: string, generation: number, revision: number): string {
  const base = objectPrefix({ organizationId: auth.organizationId, meetingId, generation });
  return revision === 0 ? base : `${base}revisions/${revision}/`;
}
async function read(env: ReadRevisionEnv, key: string, fence: () => Promise<void>): Promise<unknown | null> {
  await fence();
  const item = await env.ARTIFACTS.get(key);
  await fence();
  if (!item) return null;
  if (!Number.isSafeInteger(item.size) || item.size < 0 || item.size > MAX_BYTES) throw new HttpError(502, "Meeting artifact oversized");
  const bytes = await item.arrayBuffer();
  await fence();
  if (bytes.byteLength > MAX_BYTES) throw new HttpError(502, "Meeting artifact oversized");
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
}
async function notes(env: ReadRevisionEnv, auth: RevisionReader, meetingId: string, current: Snapshot, fence: () => Promise<void>) {
  const base = prefix(auth, meetingId, current.generation!, current.revision);
  if (current.revision === 0 && (current.transcript_key !== `${base}transcript.json` || current.summary_key !== `${base}summary.json`)) throw new Error("Invalid original artifact references");
  const transcript = await read(env, `${base}transcript.json`, fence);
  validateTranscript(transcript);
  const summary = await read(env, `${base}summary.json`, fence);
  validateSummary(summary, transcript);
  return { transcript, summary };
}
function validateRequest(input: RevisionRequest): void {
  const value = object(input);
  if (Object.keys(value).some(key => !["expectedGeneration", "expectedRevision", "edits", "regenerateSummary", "idempotencyKey"].includes(key)) ||
    !Number.isSafeInteger(input.expectedGeneration) || input.expectedGeneration < 1 || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0 || input.expectedRevision >= Number.MAX_SAFE_INTEGER ||
    typeof input.regenerateSummary !== "boolean" || typeof input.idempotencyKey !== "string" || !ID.test(input.idempotencyKey) ||
    (input.edits !== undefined && (!Array.isArray(input.edits) || input.edits.length > 200))) throw new HttpError(400, "Invalid revision request");
  const ids = new Set<string>();
  for (const edit of input.edits ?? []) {
    const v = object(edit);
    if (Object.keys(v).some(key => !["segmentId", "text", "speaker"].includes(key)) || typeof edit.segmentId !== "string" || !edit.segmentId || ids.has(edit.segmentId) ||
      (!Object.hasOwn(v, "text") && !Object.hasOwn(v, "speaker")) ||
      (Object.hasOwn(v, "text") && (typeof edit.text !== "string" || !edit.text.trim() || edit.text.length > 10_000)) ||
      (Object.hasOwn(v, "speaker") && edit.speaker !== null && (typeof edit.speaker !== "string" || !edit.speaker.trim() || edit.speaker.length > 200))) throw new HttpError(400, "Invalid transcript edit");
    ids.add(edit.segmentId);
  }
}

export async function getCurrentRevision(env: ReadRevisionEnv, auth: RevisionReader, meetingId: string): Promise<{ revision: number; transcript: Transcript; summary: Summary } | null> {
  if (typeof meetingId !== "string" || !ID.test(meetingId)) throw new HttpError(404, "Meeting not found");
  const current = await snapshot(env, auth, meetingId);
  if (!current) return null;
  const changed = new HttpError(409, "Meeting notes changed during read");
  const fence = async () => {
    const next = await snapshot(env, auth, meetingId);
    if (!next || next.generation !== current.generation || next.revision !== current.revision) throw changed;
  };
  try {
    const result = await notes(env, auth, meetingId, current, fence);
    await fence();
    return { revision: current.revision, ...result };
  } catch (error) {
    if (error === changed) return null;
    throw error;
  }
}

export async function requestRevision(env: RevisionEnv, auth: AuthSession, meetingId: string, input: RevisionRequest): Promise<{ revision: number; status: "pending" | "ready" }> {
  if (typeof meetingId !== "string" || !ID.test(meetingId)) throw new HttpError(404, "Meeting not found");
  validateRequest(input);
  // Copy validated input before the first await so a caller cannot change its digest or edits.
  input = structuredClone(input);
  const org = auth.organizationId, generation = input.expectedGeneration;
  const identity = [org, meetingId, generation];
  const liveArgs = [...identity, auth.userId];
  const digest = await hash(JSON.stringify({ generation, revision: input.expectedRevision, regenerateSummary: input.regenerateSummary,
    edits: (input.edits ?? []).map(edit => ({ segmentId: edit.segmentId, ...(Object.hasOwn(edit, "text") ? { text: edit.text } : {}), ...(Object.hasOwn(edit, "speaker") ? { speaker: edit.speaker } : {}) })).sort((a, b) => a.segmentId.localeCompare(b.segmentId)) }));
  const current = await snapshot(env, auth, meetingId, true);
  if (!current || current.generation !== generation) throw new HttpError(409, "Meeting notes are not ready or capture changed");
  const lookup = () => env.JOBS.prepare("SELECT * FROM meeting_revisions WHERE organization_id = ? AND meeting_id = ? AND generation = ? AND idempotency_key = ?")
    .bind(...identity, input.idempotencyKey).first<RevisionRow>();
  let existing = await lookup();
  if (existing && existing.payload_digest !== digest) throw new HttpError(409, "Idempotency key belongs to another revision request");
  if (existing?.status === "ready") {
    const next = await snapshot(env, auth, meetingId, true);
    if (!next || next.generation !== generation) throw new HttpError(409, "Meeting capture changed");
    return { revision: existing.revision, status: "ready" };
  }
  if (current.revision !== input.expectedRevision) throw new HttpError(409, "Meeting revision changed");
  const original = await notes(env, auth, meetingId, current, async () => {
    const next = await snapshot(env, auth, meetingId, true);
    if (!next || next.generation !== generation || next.revision !== input.expectedRevision) throw new HttpError(409, "Meeting revision changed");
  });
  const edits = new Map((input.edits ?? []).map(edit => [edit.segmentId, edit]));
  const ids = new Set(original.transcript.segments.map(segment => segment.id));
  if ([...edits.keys()].some(id => !ids.has(id))) throw new HttpError(400, "Unknown transcript segment");
  const revision = input.expectedRevision + 1;
  const claim = crypto.randomUUID();
  const fence = async () => {
    const next = await snapshot(env, auth, meetingId, true);
    if (!next || next.generation !== generation || next.revision !== input.expectedRevision) throw new HttpError(409, "Meeting revision changed");
    const owned = await env.JOBS.prepare(`SELECT 1 FROM meeting_revisions WHERE organization_id = ? AND meeting_id = ? AND generation = ? AND revision = ?
      AND status = 'pending' AND claim_id = ? AND lease_until > ? AND EXISTS (${LIVE})`)
      .bind(...identity, revision, claim, Date.now(), ...liveArgs).first();
    if (!owned) throw new HttpError(409, "Revision claim changed");
  };
  await env.JOBS.prepare(`INSERT INTO meeting_revision_heads (organization_id, meeting_id, generation)
    SELECT ?, ?, ? WHERE EXISTS (${LIVE}) ON CONFLICT DO NOTHING`).bind(...identity, ...liveArgs).run();
  const acquired = await env.JOBS.prepare(`INSERT INTO meeting_revisions
    (organization_id, meeting_id, generation, revision, expected_revision, idempotency_key, payload_digest, status, claim_id, lease_until)
    SELECT ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ? WHERE EXISTS (${LIVE})
      AND EXISTS (SELECT 1 FROM meeting_revision_heads WHERE organization_id = ? AND meeting_id = ? AND generation = ? AND revision = ?)
    ON CONFLICT DO NOTHING`).bind(...identity, revision, input.expectedRevision, input.idempotencyKey, digest, claim, Date.now() + 10 * 60_000, ...liveArgs, ...identity, input.expectedRevision).run();
  if (acquired.meta.changes !== 1) {
    existing = await lookup();
    const next = await snapshot(env, auth, meetingId, true);
    if (!next || next.generation !== generation || !existing || existing.payload_digest !== digest) throw new HttpError(409, "Another revision is in progress");
    if (existing.status === "ready") return { revision: existing.revision, status: "ready" };
    if (next.revision !== input.expectedRevision) throw new HttpError(409, "Meeting revision changed");
    if (existing.claim_id && existing.lease_until! > Date.now()) return { revision: existing.revision, status: "pending" };
    const reclaimed = await env.JOBS.prepare(`UPDATE meeting_revisions SET claim_id = ?, lease_until = ?
      WHERE organization_id = ? AND meeting_id = ? AND generation = ? AND revision = ? AND payload_digest = ? AND status = 'pending'
      AND (claim_id IS NULL OR lease_until <= ?) AND EXISTS (${LIVE})
      AND EXISTS (SELECT 1 FROM meeting_revision_heads WHERE organization_id = ? AND meeting_id = ? AND generation = ? AND revision = ?)`)
      .bind(claim, Date.now() + 10 * 60_000, ...identity, revision, digest, Date.now(), ...liveArgs, ...identity, input.expectedRevision).run();
    if (reclaimed.meta.changes !== 1) throw new HttpError(409, "Revision claim changed");
  }
  try {
    await fence();
    const transcript: Transcript = { segments: original.transcript.segments.map(segment => {
      const edit = edits.get(segment.id);
      return { ...segment, ...(edit && Object.hasOwn(edit, "text") ? { text: edit.text! } : {}), ...(edit && Object.hasOwn(edit, "speaker") ? { speaker: edit.speaker! } : {}) };
    }) };
    validateTranscript(transcript);
    const base = prefix(auth, meetingId, generation, revision);
    const storedTranscript = await read(env, `${base}transcript.json`, fence);
    if (storedTranscript !== null && JSON.stringify(storedTranscript) !== JSON.stringify(transcript)) throw new Error("Immutable revision transcript conflict");
    const storedSummary = await read(env, `${base}summary.json`, fence);
    let summary: Summary = original.summary;
    if (storedSummary !== null) {
      if (storedTranscript === null) throw new Error("Incomplete revision artifacts");
      validateSummary(storedSummary, transcript);
      if (!input.regenerateSummary && JSON.stringify(storedSummary) !== JSON.stringify(summary)) throw new Error("Immutable revision summary conflict");
      summary = storedSummary;
    } else if (input.regenerateSummary) {
      const settings = await effectiveSummarySettings(env.JOBS, { organizationId: org, meetingId, generation });
      await fence();
      const ai: AiBinding = { async run(model, value) {
        await fence();
        const result = await env.AI.run(model, value);
        await fence();
        return result;
      } };
      let result: unknown;
      try { result = JSON.parse(await new WorkersAiSummarizer(ai, settings).summarize(transcript)); }
      catch (error) { await fence(); throw error; }
      await fence();
      validateSummary(result, transcript);
      summary = result;
    }
    validateSummary(summary, transcript);
    // The storage adapter's conflict reads are fenced as well as its conditional writes.
    const storage = new R2PrivateStorage({
      async get(key) { await fence(); const result = await env.ARTIFACTS.get(key); await fence();
        return result ? { size: result.size, httpMetadata: result.httpMetadata, async arrayBuffer() { await fence(); const bytes = await result.arrayBuffer(); await fence(); if (bytes.byteLength > MAX_BYTES) throw new Error("Revision artifact oversized"); return bytes; } } : null; },
      async put(key, bytes, options) { await fence(); const result = await env.ARTIFACTS.put(key, bytes, options); await fence(); return result; },
    });
    for (const [name, value] of [["transcript", transcript], ["summary", summary]] as const) {
      const body = new TextEncoder().encode(JSON.stringify(value));
      if (body.byteLength > MAX_BYTES) throw new HttpError(400, "Revision artifact oversized");
      await storage.put(`${base}${name}.json`, { body, contentType: "application/json" });
    }
    await fence();
    await env.JOBS.batch([
      env.JOBS.prepare(`UPDATE meeting_revision_heads SET revision = ? WHERE organization_id = ? AND meeting_id = ? AND generation = ? AND revision = ?
        AND EXISTS (${LIVE}) AND EXISTS (SELECT 1 FROM meeting_revisions r WHERE r.organization_id = ? AND r.meeting_id = ? AND r.generation = ? AND r.revision = ? AND r.status = 'pending' AND r.claim_id = ? AND r.lease_until > ?)`)
        .bind(revision, ...identity, input.expectedRevision, ...liveArgs, ...identity, revision, claim, Date.now()),
      env.JOBS.prepare(`UPDATE meeting_revisions SET status = 'ready', claim_id = NULL, lease_until = NULL
        WHERE organization_id = ? AND meeting_id = ? AND generation = ? AND revision = ? AND claim_id = ? AND status = 'pending'
        AND EXISTS (${LIVE}) AND EXISTS (SELECT 1 FROM meeting_revision_heads h WHERE h.organization_id = ? AND h.meeting_id = ? AND h.generation = ? AND h.revision = ?)`)
        .bind(...identity, revision, claim, ...liveArgs, ...identity, revision),
    ]);
    const published = await lookup();
    const next = await snapshot(env, auth, meetingId, true);
    if (!published || published.status !== "ready" || !next || next.generation !== generation || next.revision !== revision) throw new HttpError(409, "Revision publication lost its fence");
    return { revision, status: "ready" };
  } finally {
    await env.JOBS.prepare(`UPDATE meeting_revisions SET claim_id = NULL, lease_until = NULL
      WHERE organization_id = ? AND meeting_id = ? AND generation = ? AND revision = ? AND claim_id = ? AND status = 'pending'`)
      .bind(...identity, revision, claim).run();
  }
}
