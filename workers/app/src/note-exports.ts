import { accessToken } from "./auth.ts";
import type { AuthSession } from "./auth.ts";
import { createDocument, documentUrl, insertDocumentNotes, UnknownExport } from "./google-docs.ts";
import { getMeeting } from "./meetings.ts";
import { chooseNotesLink, currentExportNotes, EXPORT_REVISION_MATCH, notesExportKey, requireCurrentExportRevision, requireExportApproval, slackLinkMessage } from "./sharing-policy.ts";
import { authorizeMembership } from "./security.ts";
import { postSlackLink } from "./slack.ts";
import { settings } from "./settings.ts";
import { appOrigin, hash, HttpError, object } from "./runtime.ts";
import type { Env } from "./runtime.ts";
interface ExportRow { status: string; url: string | null; external_id: string | null; provider_version: string }
interface Installation { version: string; metadata_json: string }
// A late provider result must not republish success, but its known external identity stays reconcilable unless the meeting was deleted.
async function persistUnknownExternal(env: Env, operationKey: string, claim: string, org: string, meetingId: string, externalId: string, url: string | null) {
  await env.JOBS.prepare(`UPDATE note_exports SET status = 'unknown', external_id = ?, url = ?
    WHERE operation_key = ? AND claim_id = ? AND status IN ('pending', 'unknown')
    AND NOT EXISTS (SELECT 1 FROM deleted_meetings WHERE organization_id = ? AND meeting_id = ?)`)
    .bind(externalId, url, operationKey, claim, org, meetingId).run();
}
export async function noteExportStatuses(env: Env, org: string, meetingId: string, generation: number, revision = 0, includeOperationKeys = false) {
  await env.JOBS.prepare("UPDATE note_exports SET status = 'unknown' WHERE organization_id = ? AND meeting_id = ? AND generation = ? AND revision = ? AND status = 'pending' AND lease_until <= ?")
    .bind(org, meetingId, generation, revision, Date.now()).run();
  const rows = (await env.JOBS.prepare("SELECT kind, destination, status, url FROM note_exports WHERE organization_id = ? AND meeting_id = ? AND generation = ? AND revision = ? ORDER BY created_at")
    .bind(org, meetingId, generation, revision).all<{ kind: string; destination: string; status: string; url: string | null }>()).results;
  const doc = rows.find(row => row.kind === "google-doc");
  return { googleDoc: doc ? { status: doc.status, ...(doc.url ? { url: doc.url } : {}), ...(includeOperationKeys && doc.status === "unknown" ? { operationKey: notesExportKey(org, meetingId, generation, "google-doc", doc.destination, revision) } : {}) } : null,
    slack: rows.filter(row => row.kind === "slack").map(row => ({ channelId: row.destination.slice(row.destination.indexOf("_") + 1), status: row.status, ...(row.url ? { url: row.url } : {}), ...(includeOperationKeys && row.status === "unknown" ? { operationKey: notesExportKey(org, meetingId, generation, "slack", row.destination, revision) } : {}) })) };
}
export async function exportNotes(env: Env, auth: AuthSession, meetingId: string, generation: number, kind: "google-doc" | "slack", retryFailed = false, expectedRevision = 0): Promise<{ status: string; url?: string }> {
  const org = auth.organizationId;
  if (retryFailed && !authorizeMembership(auth, org, "configure")) throw new HttpError(403, "Only workspace owners and admins can retry failed exports");
  const meeting = await getMeeting(env, org, meetingId);
  await requireCurrentExportRevision(env, org, meetingId, meeting.generation, expectedRevision, auth.userId);
  try { requireExportApproval(auth, org, generation, meeting.generation, true); } catch { throw new HttpError(409, "Meeting generation changed. Reload and approve the current notes."); }
  const provider = kind === "google-doc" ? "google_drive" : "slack";
  const installation = await env.JOBS.prepare("SELECT version, metadata_json FROM oauth_connections WHERE organization_id = ? AND provider = ?").bind(org, provider).first<Installation>();
  if (!installation) throw new HttpError(409, kind === "google-doc" ? "Connect Google Drive first" : "Connect Slack first");
  // The Slack destination is the admin-pinned workspace channel; a member-chosen channel would
  // let notes reach channels the requester cannot read.
  const channel = kind === "slack" ? (await settings(env, org)).slackChannel : null;
  if (kind === "slack" && !channel) throw new HttpError(409, "A workspace admin must choose the Slack destination channel in settings first");
  const metadata = object(JSON.parse(installation.metadata_json));
  if (kind === "slack" && (typeof metadata.teamId !== "string" || !/^[A-Z0-9]{2,64}$/.test(metadata.teamId))) throw new HttpError(409, "Reconnect Slack to verify the workspace");
  const destination = channel ? `${metadata.teamId}_${channel}` : "drive";
  const key = notesExportKey(org, meetingId, generation, kind, destination, expectedRevision);
  await env.JOBS.prepare("UPDATE note_exports SET status = 'unknown' WHERE operation_key = ? AND status = 'pending' AND lease_until <= ?").bind(key, Date.now()).run();
  const existing = await env.JOBS.prepare("SELECT status, url, external_id, provider_version FROM note_exports WHERE operation_key = ?").bind(key).first<ExportRow>();
  if (existing) {
    if (existing.provider_version !== installation.version) throw new HttpError(409, "This export belongs to a previous connector installation. Reconcile it manually before sharing.");
    if (!(retryFailed && existing.status === "failed" && existing.external_id === null)) {
      await requireCurrentExportRevision(env, org, meetingId, generation, expectedRevision, auth.userId);
      return { status: existing.status, ...(existing.url ? { url: existing.url } : {}) };
    }
  }
  const { summary } = await currentExportNotes(env, org, meeting, expectedRevision, auth.userId);
  if (!summary) throw new HttpError(409, "Meeting notes are not ready");
  const text = `${meeting.title}\n\n${summary.overview}\n\nDecisions\n${summary.decisions.map(item => `- ${item.text} [${item.evidence.join(", ")}]`).join("\n")}\n\nActions\n${summary.actions.map(item => `- ${item.text} [${item.evidence.join(", ")}]${item.owner ? ` (owner: ${item.owner})` : ""}${item.due ? ` (due: ${item.due})` : ""}`).join("\n")}\n`;
  if (text.length > 200_000) throw new HttpError(422, "Meeting notes exceed the export size limit");
  let selectedUrl: string | undefined;
  let driveVersion: string | null = null;
  let message: string | undefined;
  if (kind === "slack") {
    const drive = await env.JOBS.prepare("SELECT version FROM oauth_connections WHERE organization_id = ? AND provider = 'google_drive'").bind(org).first<{ version: string }>();
    driveVersion = drive?.version ?? null;
    const document = await env.JOBS.prepare("SELECT url FROM note_exports WHERE organization_id = ? AND meeting_id = ? AND generation = ? AND revision = ? AND kind = 'google-doc' AND status = 'succeeded' AND provider_version = ?")
      .bind(org, meetingId, generation, expectedRevision, driveVersion).first<{ url: string }>();
    try { selectedUrl = chooseNotesLink({ driveConnected: !!drive, documentUrl: document?.url ?? null, platformOrigin: appOrigin(env), meetingId }).url; }
    catch { throw new HttpError(409, "Save this generation to Google Docs before posting its link to Slack"); }
    message = slackLinkMessage(meeting.title, selectedUrl);
  }
  const fingerprint = await hash(JSON.stringify({ title: meeting.title, text, destination, selectedUrl }));
  const token = await accessToken(env, org, provider);
  const claim = crypto.randomUUID();
  const now = Date.now();
  const acquired = await env.JOBS.prepare(`INSERT INTO note_exports (operation_key, organization_id, meeting_id, generation, revision, kind, destination, fingerprint, status, claim_id, lease_until, provider_version, created_at)
    SELECT ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM oauth_connections WHERE organization_id = ? AND provider = ? AND version = ?)
      AND EXISTS (SELECT 1 FROM meeting_heads h JOIN meeting_jobs j ON j.organization_id = h.organization_id AND j.meeting_id = h.meeting_id AND j.generation = h.generation
        WHERE h.organization_id = ? AND h.meeting_id = ? AND h.generation = ? AND h.tombstoned = 0 AND j.tombstoned = 0 AND j.state = 'ready'
        AND NOT EXISTS (SELECT 1 FROM deleted_meetings d WHERE d.organization_id = h.organization_id AND d.meeting_id = h.meeting_id))
      AND ${EXPORT_REVISION_MATCH}
      AND (? = 'google-doc' OR (SELECT version FROM oauth_connections WHERE organization_id = ? AND provider = 'google_drive') IS ?)
      AND EXISTS (SELECT 1 FROM memberships WHERE organization_id = ? AND user_id = ? AND role IN ${retryFailed ? "('owner', 'admin')" : "('owner', 'admin', 'member')"})
    ON CONFLICT (operation_key) DO UPDATE SET status = 'pending', claim_id = excluded.claim_id, lease_until = excluded.lease_until,
      fingerprint = excluded.fingerprint, url = NULL
      WHERE note_exports.status = 'failed' AND note_exports.external_id IS NULL AND note_exports.provider_version = excluded.provider_version AND ? = 1`)
    .bind(key, org, meetingId, generation, expectedRevision, kind, destination, fingerprint, claim, now + 90_000, installation.version, now,
      org, provider, installation.version, org, meetingId, generation, org, meetingId, generation, expectedRevision, kind, org, driveVersion, org, auth.userId, retryFailed ? 1 : 0).run();
  if (acquired.meta.changes !== 1) {
    const row = await env.JOBS.prepare("SELECT status, url FROM note_exports WHERE operation_key = ?").bind(key).first<ExportRow>();
    if (row) {
      await requireCurrentExportRevision(env, org, meetingId, generation, expectedRevision, auth.userId);
      return { status: row.status, ...(row.url ? { url: row.url } : {}) };
    }
    throw new HttpError(409, "Meeting or connector changed. Reload before exporting.");
  }
  let createdId: string | undefined;
  let resultUrl = selectedUrl;
  await requireCurrentExportRevision(env, org, meetingId, generation, expectedRevision, auth.userId);
  try {
    if (kind === "google-doc") {
      createdId = await createDocument(token, meeting.title);
      resultUrl = documentUrl(createdId);
      const persisted = await env.JOBS.prepare(`UPDATE note_exports SET external_id = ?, url = ? WHERE operation_key = ? AND claim_id = ? AND status = 'pending' AND lease_until > ?
        AND NOT EXISTS (SELECT 1 FROM deleted_meetings WHERE organization_id = ? AND meeting_id = ?)`)
        .bind(createdId, resultUrl, key, claim, Date.now(), org, meetingId).run();
      if (persisted.meta.changes !== 1) {
        await persistUnknownExternal(env, key, claim, org, meetingId, createdId, resultUrl);
        throw new UnknownExport("Document was created; manual reconciliation required");
      }
      // Revalidate claim and meeting liveness before the second external write, not only the connector.
      const live = await env.JOBS.prepare(`SELECT 1 AS present FROM note_exports WHERE operation_key = ? AND claim_id = ? AND status = 'pending' AND lease_until > ?
        AND EXISTS (SELECT 1 FROM meeting_heads h JOIN meeting_jobs j ON j.organization_id = h.organization_id AND j.meeting_id = h.meeting_id AND j.generation = h.generation
          WHERE h.organization_id = ? AND h.meeting_id = ? AND h.generation = ? AND h.tombstoned = 0 AND j.tombstoned = 0 AND j.state = 'ready'
          AND NOT EXISTS (SELECT 1 FROM deleted_meetings d WHERE d.organization_id = h.organization_id AND d.meeting_id = h.meeting_id))
        AND ${EXPORT_REVISION_MATCH}
        AND EXISTS (SELECT 1 FROM memberships WHERE organization_id = ? AND user_id = ? AND role IN ('owner', 'admin', 'member'))
        AND EXISTS (SELECT 1 FROM oauth_connections WHERE organization_id = ? AND provider = ? AND version = ?)`)
        .bind(key, claim, Date.now(), org, meetingId, generation, org, meetingId, generation, expectedRevision, org, auth.userId, org, provider, installation.version).first();
      if (!live) throw new UnknownExport("Document was created; meeting or claim changed before content insertion");
      await insertDocumentNotes(token, createdId, text);
    } else {
      createdId = (await postSlackLink(token, channel!, message!)).id;
    }
    const saved = await env.JOBS.prepare(`UPDATE note_exports SET status = 'succeeded', external_id = ?, url = ?
      WHERE operation_key = ? AND claim_id = ? AND status = 'pending' AND lease_until > ?
      AND EXISTS (SELECT 1 FROM oauth_connections WHERE organization_id = ? AND provider = ? AND version = ?)
      AND EXISTS (SELECT 1 FROM meeting_heads WHERE organization_id = ? AND meeting_id = ? AND generation = ? AND tombstoned = 0)
      AND NOT EXISTS (SELECT 1 FROM deleted_meetings WHERE organization_id = ? AND meeting_id = ?)
      AND ${EXPORT_REVISION_MATCH}
      AND EXISTS (SELECT 1 FROM memberships WHERE organization_id = ? AND user_id = ? AND role IN ('owner', 'admin', 'member'))`)
      .bind(createdId, resultUrl ?? null, key, claim, Date.now(), org, provider, installation.version, org, meetingId, generation, org, meetingId, org, meetingId, generation, expectedRevision, org, auth.userId).run();
    if (saved.meta.changes !== 1) {
      await persistUnknownExternal(env, key, claim, org, meetingId, createdId, resultUrl ?? null);
      throw new UnknownExport("Meeting or connector changed after external write");
    }
    return { status: "succeeded", ...(resultUrl ? { url: resultUrl } : {}) };
  } catch (error) {
    const status = error instanceof HttpError && !createdId ? "failed" : "unknown";
    await env.JOBS.prepare("UPDATE note_exports SET status = ? WHERE operation_key = ? AND claim_id = ? AND status = 'pending'").bind(status, key, claim).run();
    return { status, ...(resultUrl ? { url: resultUrl } : {}) };
  }
}
