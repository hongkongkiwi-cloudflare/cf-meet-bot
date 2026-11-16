import { decryptTokens } from "./auth.ts";
import type { AuthSession } from "./auth.ts";
import { documentUrl } from "./google-docs.ts";
import { getMeeting } from "./meetings.ts";
import { currentExportNotes, EXPORT_REVISION_MATCH, requireCurrentExportRevision } from "./sharing-policy.ts";
import { boundedJson, hash, HttpError, object } from "./runtime.ts";
import type { Env } from "./runtime.ts";

export interface ReconcileRequest { kind: "linear" | "google-doc" | "slack"; operationKey: string }
export interface ReconcileResult {
  status: "succeeded" | "unknown" | "failed";
  externalFound: boolean | null;
  url?: string;
  reason: "verified" | "not_found" | "insufficient_evidence" | "unavailable";
}
interface ExportRow {
  operation_key: string; organization_id: string; meeting_id: string; generation: number; revision: number;
  kind: string; destination: string; fingerprint: string; status: string; claim_id: string;
  provider_version: string; external_id: string | null; url: string | null;
}

async function requireAuthority(env: Env, auth: AuthSession): Promise<void> {
  const member = await env.JOBS.prepare("SELECT 1 FROM memberships WHERE organization_id = ? AND user_id = ? AND role IN ('owner', 'admin')")
    .bind(auth.organizationId, auth.userId).first();
  if (!member) throw new HttpError(403, "Only workspace owners and admins can reconcile exports");
}

async function fences(env: Env, auth: AuthSession, row: ExportRow, provider: string, checkVersion: boolean): Promise<void> {
  await requireAuthority(env, auth);
  await requireCurrentExportRevision(env, auth.organizationId, row.meeting_id, row.generation, row.revision, auth.userId);
  if (row.kind !== "linear") {
    const unchanged = await env.JOBS.prepare(`SELECT 1 FROM note_exports WHERE operation_key = ? AND organization_id = ? AND meeting_id = ? AND generation = ? AND revision = ?
      AND kind = ? AND destination = ? AND fingerprint = ? AND status = ? AND claim_id = ? AND provider_version = ? AND external_id IS ? AND url IS ?`)
      .bind(row.operation_key, auth.organizationId, row.meeting_id, row.generation, row.revision, row.kind, row.destination, row.fingerprint, row.status, row.claim_id, row.provider_version, row.external_id, row.url).first();
    if (!unchanged) throw new HttpError(409, "Export changed during reconciliation");
  }
  if (checkVersion) {
    const connection = await env.JOBS.prepare("SELECT version FROM oauth_connections WHERE organization_id = ? AND provider = ?")
      .bind(auth.organizationId, provider).first<{ version: string }>();
    if (!connection || connection.version !== row.provider_version) throw new HttpError(409, "Export connection changed");
  }
}

function documentText(value: Record<string, unknown>): string | null {
  if (value.tabs !== undefined || value.headers !== undefined || value.footers !== undefined || value.footnotes !== undefined || value.suggestedDocumentStyleChanges !== undefined) return null;
  const body = object(value.body);
  if (!Array.isArray(body.content)) return null;
  let text = "";
  for (const item of body.content) {
    const part = object(item);
    if (part.sectionBreak !== undefined && part.paragraph === undefined && part.table === undefined && part.tableOfContents === undefined) continue;
    if (part.table !== undefined || part.tableOfContents !== undefined || part.sectionBreak !== undefined) return null;
    const paragraph = object(part.paragraph);
    if (!Array.isArray(paragraph.elements) || paragraph.elements.length === 0) return null;
    for (const item of paragraph.elements) {
      const element = object(item);
      if (element.autoText !== undefined || element.inlineObjectElement !== undefined || element.person !== undefined || element.richLink !== undefined || element.horizontalRule !== undefined || element.equation !== undefined || element.footnoteReference !== undefined) return null;
      const run = object(element.textRun);
      if (typeof run.content !== "string" || run.suggestedInsertionIds !== undefined || run.suggestedDeletionIds !== undefined) return null;
      text += run.content;
    }
  }
  return text;
}

export async function reconcileExport(env: Env, auth: AuthSession, input: ReconcileRequest): Promise<ReconcileResult> {
  await requireAuthority(env, auth);
  if (!input || !["linear", "google-doc", "slack"].includes(input.kind) || typeof input.operationKey !== "string") throw new HttpError(400, "Invalid reconciliation request");
  const org = auth.organizationId;
  const row = input.kind === "linear"
    ? await env.JOBS.prepare("SELECT operation_key, organization_id, meeting_id, generation, revision, 'linear' AS kind, status, issue_id AS external_id, issue_url AS url FROM linear_exports WHERE operation_key = ? AND organization_id = ?")
      .bind(input.operationKey, org).first<ExportRow>()
    : await env.JOBS.prepare("SELECT * FROM note_exports WHERE operation_key = ? AND organization_id = ? AND kind = ?")
      .bind(input.operationKey, org, input.kind).first<ExportRow>();
  if (!row) throw new HttpError(404, "Export not found");
  const provider = input.kind === "google-doc" ? "google_drive" : input.kind;
  await fences(env, auth, row, provider, input.kind !== "linear" && !!row.provider_version);
  const safeUrl = input.kind === "google-doc" && row.external_id && /^[A-Za-z0-9_-]{1,256}$/.test(row.external_id) && row.url === documentUrl(row.external_id) ? row.url : undefined;
  const locator = safeUrl ? { url: safeUrl } : {};
  if (row.status === "succeeded") return { status: "succeeded", externalFound: true, ...locator, reason: "verified" };
  if (row.status === "failed") return { status: "failed", externalFound: row.external_id ? true : null, ...locator, reason: "insufficient_evidence" };
  if (input.kind === "slack") return { status: "unknown", externalFound: null, ...locator, reason: "unavailable" };
  if (input.kind === "linear" || !row.external_id || !/^[A-Za-z0-9_-]{1,256}$/.test(row.external_id) || !row.provider_version || !row.fingerprint || row.status !== "unknown")
    return { status: "unknown", externalFound: null, ...locator, reason: "insufficient_evidence" };

  const meeting = await getMeeting(env, org, row.meeting_id);
  const { summary } = await currentExportNotes(env, org, meeting, row.revision, auth.userId);
  if (!summary) throw new HttpError(409, "Meeting notes are not ready");
  const text = `${meeting.title}\n\n${summary.overview}\n\nDecisions\n${summary.decisions.map(item => `- ${item.text} [${item.evidence.join(", ")}]`).join("\n")}\n\nActions\n${summary.actions.map(item => `- ${item.text} [${item.evidence.join(", ")}]${item.owner ? ` (owner: ${item.owner})` : ""}${item.due ? ` (due: ${item.due})` : ""}`).join("\n")}\n`;
  const fingerprint = await hash(JSON.stringify({ title: meeting.title, text, destination: row.destination, selectedUrl: undefined }));
  if (fingerprint !== row.fingerprint) {
    await fences(env, auth, row, provider, true);
    return { status: "unknown", externalFound: null, ...locator, reason: "insufficient_evidence" };
  }
  const connection = await env.JOBS.prepare("SELECT encrypted_tokens, version FROM oauth_connections WHERE organization_id = ? AND provider = 'google_drive'")
    .bind(org).first<{ encrypted_tokens: string; version: string }>();
  if (!connection || connection.version !== row.provider_version) throw new HttpError(409, "Export connection changed");
  let result: ReconcileResult = { status: "unknown", externalFound: null, ...locator, reason: "unavailable" };
  try {
    const tokens = await decryptTokens(env, org, provider, connection.encrypted_tokens);
    if (tokens.expires_at > Date.now() + 60_000) {
      await fences(env, auth, row, provider, true);
      const response = await fetch(`https://docs.googleapis.com/v1/documents/${encodeURIComponent(row.external_id)}`, { method: "GET", redirect: "manual", headers: { Authorization: `Bearer ${tokens.access_token}` }, signal: AbortSignal.timeout(20_000) });
      if (response.status === 404) {
        await response.body?.cancel();
        result = { status: "unknown", externalFound: false, ...locator, reason: "not_found" };
      } else if (!response.ok) await response.body?.cancel();
      else {
        const data = object(await boundedJson(response));
        if (data.documentId === row.external_id) {
          result = { status: "unknown", externalFound: true, ...locator, reason: "insufficient_evidence" };
          const content = documentText(data);
          if (data.title === meeting.title.slice(0, 255) && content === `${text}\n`) result = { status: "succeeded", externalFound: true, ...locator, reason: "verified" };
        } else result = { status: "unknown", externalFound: null, ...locator, reason: "insufficient_evidence" };
      }
    }
  } catch (error) {
    if (error instanceof HttpError && (error.status === 403 || error.status === 409)) throw error;
  }
  await fences(env, auth, row, provider, true);
  if (result.status !== "succeeded") return result;
  const saved = await env.JOBS.prepare(`UPDATE note_exports SET status = 'succeeded'
    WHERE operation_key = ? AND organization_id = ? AND meeting_id = ? AND generation = ? AND revision = ? AND kind = ?
      AND destination = ? AND fingerprint = ? AND status = 'unknown' AND claim_id = ? AND provider_version = ? AND external_id = ? AND url IS ?
      AND EXISTS (SELECT 1 FROM oauth_connections WHERE organization_id = ? AND provider = ? AND version = ?)
      AND EXISTS (SELECT 1 FROM meeting_heads h JOIN meeting_jobs j ON j.organization_id = h.organization_id AND j.meeting_id = h.meeting_id AND j.generation = h.generation
        WHERE h.organization_id = ? AND h.meeting_id = ? AND h.generation = ? AND h.tombstoned = 0 AND j.tombstoned = 0 AND j.state = 'ready'
        AND NOT EXISTS (SELECT 1 FROM deleted_meetings d WHERE d.organization_id = h.organization_id AND d.meeting_id = h.meeting_id)
        AND NOT EXISTS (SELECT 1 FROM calendar_events e WHERE e.organization_id = h.organization_id AND e.id = h.meeting_id AND e.status = 'out_of_window'))
      AND ${EXPORT_REVISION_MATCH}
      AND EXISTS (SELECT 1 FROM memberships WHERE organization_id = ? AND user_id = ? AND role IN ('owner', 'admin'))`)
    .bind(row.operation_key, org, row.meeting_id, row.generation, row.revision, row.kind, row.destination, row.fingerprint, row.claim_id, row.provider_version, row.external_id, row.url,
      org, provider, row.provider_version, org, row.meeting_id, row.generation, org, row.meeting_id, row.generation, row.revision, org, auth.userId).run();
  if (saved.meta.changes !== 1) throw new HttpError(409, "Export changed during reconciliation");
  return result;
}
