import { approvalKey, authorizeMembership } from "./security.ts";
import type { Session } from "./security.ts";
import { getCurrentRevision } from "./meeting-revisions.ts";
import { artifacts } from "./meetings.ts";
import type { Meeting } from "./meetings.ts";
import { HttpError } from "./runtime.ts";
import type { Env } from "./runtime.ts";

export const EXPORT_REVISION_MATCH = `COALESCE((SELECT revision FROM meeting_revision_heads WHERE organization_id = ? AND meeting_id = ? AND generation = ?), 0) = ?`;
export async function requireCurrentExportRevision(env: Env, org: string, meetingId: string, generation: number, revision: number, actorId?: string): Promise<void> {
  if (!Number.isSafeInteger(revision) || revision < 0) throw new HttpError(409, "Invalid meeting revision");
  const live = await env.JOBS.prepare(`SELECT 1 AS present FROM meeting_heads h JOIN meeting_jobs j
    ON j.organization_id = h.organization_id AND j.meeting_id = h.meeting_id AND j.generation = h.generation
    WHERE h.organization_id = ? AND h.meeting_id = ? AND h.generation = ? AND h.tombstoned = 0 AND j.tombstoned = 0 AND j.state = 'ready'
      AND NOT EXISTS (SELECT 1 FROM deleted_meetings d WHERE d.organization_id = h.organization_id AND d.meeting_id = h.meeting_id)
      AND NOT EXISTS (SELECT 1 FROM calendar_events e WHERE e.organization_id = h.organization_id AND e.id = h.meeting_id AND e.status = 'out_of_window')
      AND ${EXPORT_REVISION_MATCH}
      ${actorId ? "AND EXISTS (SELECT 1 FROM memberships WHERE organization_id = ? AND user_id = ? AND role IN ('owner', 'admin', 'member'))" : ""}`)
    .bind(org, meetingId, generation, org, meetingId, generation, revision, ...(actorId ? [org, actorId] : [])).first();
  if (!live) throw new HttpError(409, "Meeting notes changed. Reload and review the current revision.");
}
export async function currentExportNotes(env: Env, org: string, meeting: Meeting, revision: number, actorId?: string) {
  await requireCurrentExportRevision(env, org, meeting.id, meeting.generation, revision, actorId);
  if (revision > 0 && !actorId) throw new HttpError(403, "Current workspace membership required");
  const result = actorId ? await getCurrentRevision(env, { organizationId: org, userId: actorId }, meeting.id) : await artifacts(env, org, meeting);
  if (!result || ("revision" in result && result.revision !== revision) || !result.transcript || !result.summary) throw new HttpError(409, "Meeting notes changed or are not ready");
  await requireCurrentExportRevision(env, org, meeting.id, meeting.generation, revision, actorId);
  return { transcript: result.transcript, summary: result.summary };
}
export interface NotesLinkInput { driveConnected: boolean; documentUrl: string | null; platformOrigin: string; meetingId: string }
export function chooseNotesLink(input: NotesLinkInput): { url: string; kind: "document" | "platform" } {
  approvalKey("org", input.meetingId, 1, 0);
  const origin = new URL(input.platformOrigin);
  if (origin.protocol !== "https:" || origin.origin !== input.platformOrigin || origin.username || origin.password) throw new Error("Invalid platform origin");
  if (!input.driveConnected) return { url: `${origin.origin}/?meeting=${encodeURIComponent(input.meetingId)}`, kind: "platform" };
  if (!input.documentUrl || !/^https:\/\/docs\.google\.com\/document\/d\/[A-Za-z0-9_-]+\/edit$/.test(input.documentUrl)) throw new Error("Save meeting notes to Google Docs before sharing");
  return { url: input.documentUrl, kind: "document" };
}
export function notesExportKey(organizationId: string, meetingId: string, generation: number, kind: "google-doc" | "slack", destination: string, revision = 0): string {
  approvalKey(organizationId, meetingId, generation, 0, revision);
  if (!["google-doc", "slack"].includes(kind) || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(destination)) throw new Error("Invalid export destination");
  return JSON.stringify(revision === 0 ? [organizationId, meetingId, generation, kind, destination] : [organizationId, meetingId, generation, kind, destination, revision]);
}
export function slackLinkMessage(title: string, url: string): string {
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || /[\s<>|]/.test(url)) throw new Error("Invalid notes link");
  const literal = title.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").slice(0, 1000);
  return `${literal}\n${url}`;
}
export function requireExportApproval(session: Session | null, organizationId: string, approvedGeneration: number, currentGeneration: number, approved: boolean): void {
  if (!authorizeMembership(session, organizationId, "approve") || approved !== true || !Number.isSafeInteger(approvedGeneration) || approvedGeneration < 1 || approvedGeneration !== currentGeneration) throw new Error("Review and approve the current meeting generation");
}
