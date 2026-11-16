import type { Env } from "./runtime.ts";
import { HttpError } from "./runtime.ts";
import type { Session } from "./security.ts";
import { getMeeting } from "./meetings.ts";
import { currentExportNotes, requireCurrentExportRevision } from "./sharing-policy.ts";
import type { Meeting } from "./meetings.ts";

export interface MeetingPageOptions { query?: string; cursor?: string; limit?: number; status?: string }
export interface MeetingPage { meetings: Meeting[]; nextCursor: string | null }
export type MeetingExportFormat = "markdown" | "json" | "vtt" | "srt";
export interface MeetingNotesDownload { body: string; contentType: string; filename: string }

const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const STATUSES = new Set(["pending", "transcribed", "ready", "confirmed", "tentative", "cancelled", "declined", "invalid_event"]);
interface Cursor { v: number; org: string; query: string; status: string; time: string; id: string }
async function membership(env: Env, auth: Session): Promise<void> {
  const row = await env.JOBS.prepare("SELECT role FROM memberships WHERE organization_id = ? AND user_id = ?")
    .bind(auth.organizationId, auth.userId).first<{ role: string }>();
  if (!row || !["owner", "admin", "member"].includes(row.role)) throw new HttpError(403, "Current workspace membership required");
}
function encodeCursor(cursor: Cursor): string {
  return btoa(Array.from(new TextEncoder().encode(JSON.stringify(cursor)), byte => String.fromCharCode(byte)).join(""))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function decodeCursor(value: string, org: string, query: string, status: string): Cursor {
  try {
    if (typeof value !== "string" || value.length > 4096 || !/^[A-Za-z0-9_-]+$/.test(value)) throw new Error();
    const bytes = Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
    const cursor: Cursor = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (!cursor || Object.keys(cursor).sort().join(",") !== "id,org,query,status,time,v" || cursor.v !== 1 || cursor.org !== org || cursor.query !== query || cursor.status !== status
      || typeof cursor.time !== "string" || cursor.time.length > 128 || (cursor.time !== "" && !Number.isFinite(Date.parse(cursor.time))) || typeof cursor.id !== "string" || !ID.test(cursor.id)) throw new Error();
    return cursor;
  } catch { throw new HttpError(400, "Invalid meeting cursor"); }
}

export async function listMeetingPage(env: Env, auth: Session, options: MeetingPageOptions = {}): Promise<MeetingPage> {
  const limit = options.limit === undefined ? 25 : options.limit;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new HttpError(400, "Meeting limit must be an integer from 1 to 100");
  const query = options.query === undefined ? "" : options.query;
  const status = options.status === undefined ? "" : options.status;
  if (typeof query !== "string" || query.length > 200 || typeof status !== "string" || (status !== "" && !STATUSES.has(status))) throw new HttpError(400, "Invalid meeting title query or status");
  const org = auth.organizationId;
  const cursor = options.cursor === undefined ? null : decodeCursor(options.cursor, org, query, status);
  await membership(env, auth);
  // Search is a literal title substring, not transcript or summary full-text search.
  const pattern = `%${query.replace(/[\\%_]/g, character => `\\${character}`)}%`;
  const rows = await env.JOBS.prepare(`WITH library AS (
      SELECT e.id, COALESCE(e.start_time, '') AS time, e.title, COALESCE(j.state, e.status, 'pending') AS status
      FROM calendar_events e
      LEFT JOIN meeting_heads h ON h.organization_id = e.organization_id AND h.meeting_id = e.id
      LEFT JOIN meeting_jobs j ON j.organization_id = h.organization_id AND j.meeting_id = h.meeting_id AND j.generation = h.generation
      WHERE e.organization_id = ? AND e.status != 'out_of_window' AND COALESCE(h.tombstoned, 0) = 0 AND COALESCE(j.tombstoned, 0) = 0
        AND NOT EXISTS (SELECT 1 FROM deleted_meetings d WHERE d.organization_id = e.organization_id AND d.meeting_id = e.id)
      UNION ALL
      SELECT h.meeting_id AS id, '' AS time, 'Recorded meeting' AS title, j.state AS status
      FROM meeting_heads h JOIN meeting_jobs j ON j.organization_id = h.organization_id AND j.meeting_id = h.meeting_id AND j.generation = h.generation
      WHERE h.organization_id = ? AND h.tombstoned = 0 AND j.tombstoned = 0
        AND NOT EXISTS (SELECT 1 FROM calendar_events e WHERE e.organization_id = h.organization_id AND e.id = h.meeting_id)
        AND NOT EXISTS (SELECT 1 FROM deleted_meetings d WHERE d.organization_id = h.organization_id AND d.meeting_id = h.meeting_id)
    ) SELECT id, time FROM library WHERE title LIKE ? ESCAPE '\\' AND (? = '' OR status = ?)
      AND (? = 0 OR time < ? OR (time = ? AND id > ?)) ORDER BY time DESC, id ASC LIMIT ?`)
    .bind(org, org, pattern, status, status, cursor ? 1 : 0, cursor?.time ?? "", cursor?.time ?? "", cursor?.id ?? "", limit + 1)
    .all<{ id: string; time: string }>();
  const selected = rows.results.slice(0, limit);
  const meetings: Meeting[] = [];
  for (const row of selected) meetings.push(await getMeeting(env, org, row.id));
  const last = selected.at(-1);
  return { meetings, nextCursor: rows.results.length > limit && last ? encodeCursor({ v: 1, org, query, status, time: last.time, id: last.id }) : null };
}

async function ready(env: Env, org: string, id: string, generation: number): Promise<void> {
  const row = await env.JOBS.prepare(`SELECT 1 AS live FROM meeting_heads h JOIN meeting_jobs j
    ON j.organization_id = h.organization_id AND j.meeting_id = h.meeting_id AND j.generation = h.generation
    WHERE h.organization_id = ? AND h.meeting_id = ? AND h.generation = ? AND h.tombstoned = 0 AND j.tombstoned = 0 AND j.state = 'ready'
      AND NOT EXISTS (SELECT 1 FROM deleted_meetings d WHERE d.organization_id = h.organization_id AND d.meeting_id = h.meeting_id)
      AND NOT EXISTS (SELECT 1 FROM calendar_events e WHERE e.organization_id = h.organization_id AND e.id = h.meeting_id AND e.status = 'out_of_window')`)
    .bind(org, id, generation).first();
  if (!row) throw new HttpError(409, "Meeting notes are not ready or the meeting changed");
}
function timestamp(ms: number, separator: string): string {
  const value = Math.floor(ms);
  return `${String(Math.floor(value / 3600000)).padStart(2, "0")}:${String(Math.floor(value / 60000) % 60).padStart(2, "0")}:${String(Math.floor(value / 1000) % 60).padStart(2, "0")}${separator}${String(value % 1000).padStart(3, "0")}`;
}

export async function exportMeetingNotes(env: Env, auth: Session, meetingId: string, format: MeetingExportFormat): Promise<MeetingNotesDownload> {
  if (typeof meetingId !== "string" || !ID.test(meetingId)) throw new HttpError(404, "Meeting not found");
  if (!["markdown", "json", "vtt", "srt"].includes(format)) throw new HttpError(400, "Unsupported notes format");
  await membership(env, auth);
  const org = auth.organizationId;
  const meeting = await getMeeting(env, org, meetingId);
  await ready(env, org, meetingId, meeting.generation);
  const head = await env.JOBS.prepare("SELECT revision FROM meeting_revision_heads WHERE organization_id = ? AND meeting_id = ? AND generation = ?").bind(org, meetingId, meeting.generation).first<{ revision: number }>();
  const revision = head?.revision ?? 0;
  const { transcript, summary } = await currentExportNotes(env, org, meeting, revision, auth.userId);
  if (!transcript || !summary) throw new HttpError(409, "Meeting notes are not ready");
  // Private reads can overlap deletion, regeneration or membership revocation.
  await membership(env, auth);
  await ready(env, org, meetingId, meeting.generation);
  await requireCurrentExportRevision(env, org, meetingId, meeting.generation, revision, auth.userId);
  if (format === "json") return { body: JSON.stringify({ meeting, revision, transcript, summary }, null, 2), contentType: "application/json; charset=utf-8", filename: `${meetingId}.json` };
  if (format === "markdown") {
    const body = `# ${meeting.title}\n\n${summary.overview}\n\n## Decisions\n\n${summary.decisions.map(item => `- ${item.text} [${item.evidence.join(", ")}]`).join("\n")}\n\n## Actions\n\n${summary.actions.map(item => `- ${item.text} [${item.evidence.join(", ")}]${item.owner ? ` (owner: ${item.owner})` : ""}${item.due ? ` (due: ${item.due})` : ""}`).join("\n")}\n\n## Transcript\n\n${transcript.segments.map(segment => `${segment.speaker ? `${segment.speaker}: ` : ""}${segment.text}`).join("\n\n")}\n`;
    return { body, contentType: "text/markdown; charset=utf-8", filename: `${meetingId}.md` };
  }
  const separator = format === "vtt" ? "." : ",";
  const cues = transcript.segments.map((segment, index) => `${index + 1}\n${timestamp(segment.startMs, separator)} --> ${timestamp(segment.endMs, separator)}\n${`${segment.speaker ? `${segment.speaker}: ` : ""}${segment.text}`.replace(/\r\n?|\n/g, " ").replace(/-->/g, "→")}\n`).join("\n");
  return { body: `${format === "vtt" ? "WEBVTT\n\n" : ""}${cues}`, contentType: format === "vtt" ? "text/vtt; charset=utf-8" : "application/x-subrip; charset=utf-8", filename: `${meetingId}.${format}` };
}
