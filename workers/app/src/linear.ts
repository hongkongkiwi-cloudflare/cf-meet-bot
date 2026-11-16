import { accessToken } from "./auth.ts";
import { getMeeting } from "./meetings.ts";
import { currentExportNotes, EXPORT_REVISION_MATCH, requireCurrentExportRevision } from "./sharing-policy.ts";
import { approvalKey, safeLinearInput } from "./security.ts";
import type { LinearInput } from "./security.ts";
import { settings } from "./settings.ts";
import type { Destination } from "./settings.ts";
import { boundedJson, HttpError, object } from "./runtime.ts";
import type { Env } from "./runtime.ts";

export interface Option { id: string; name: string }
export interface LinearOptions { teams: Option[]; projects: Option[]; assignees: Option[]; labels: Option[] }
export class AmbiguousWrite extends Error {}
export async function graphql(token: string, query: string, variables: Record<string, unknown>, writing = false): Promise<Record<string, unknown>> {
  let response: Response;
  try { response = await fetch("https://api.linear.app/graphql", { method: "POST", redirect: "manual", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ query, variables }), signal: AbortSignal.timeout(20_000) }); }
  catch { if (writing) throw new AmbiguousWrite("Issue creation outcome is unknown"); throw new HttpError(502, "Linear is unavailable"); }
  if (!response.ok) {
    if (writing && response.status >= 500) throw new AmbiguousWrite("Issue creation outcome is unknown");
    throw new HttpError(502, "Linear rejected the request");
  }
  let value: Record<string, unknown>;
  try { value = object(await boundedJson(response)); }
  catch { if (writing) throw new AmbiguousWrite("Issue creation outcome is unknown"); throw new HttpError(502, "Invalid Linear response"); }
  if (value.errors !== undefined) {
    if (!Array.isArray(value.errors) || value.errors.length) {
      if (writing) throw new AmbiguousWrite("Linear returned errors; check for an existing issue before reconciling");
      throw new HttpError(502, "Linear returned GraphQL errors");
    }
  }
  if (!value.data || typeof value.data !== "object" || Array.isArray(value.data)) {
    if (writing) throw new AmbiguousWrite("Issue creation outcome is unknown");
    throw new HttpError(502, "Missing Linear result");
  }
  return value.data as Record<string, unknown>;
}
// Field names and arguments are verified against @linear/sdk 102.0.0 generated schema.
async function optionsPage(token: string, field: "teams" | "projects" | "users" | "issueLabels", teamId?: string): Promise<Option[]> {
  const result: Option[] = [];
  let after: string | null = null;
  const teamField = { teams: "teams", projects: "projects", users: "members", issueLabels: "labels" }[field];
  for (let page = 0; page < 10; page++) {
    const selection = `${teamId ? teamField : field}(first: 100, after: $after) { nodes { id name } pageInfo { hasNextPage endCursor } }`;
    const query = teamId ? `query Options($after: String, $teamId: String!) { team(id: $teamId) { ${selection} } }` : `query Options($after: String) { ${selection} }`;
    const data = await graphql(token, query, { after, ...(teamId ? { teamId } : {}) });
    const connection = object(teamId ? object(data.team)[teamField] : data[field]);
    if (!Array.isArray(connection.nodes)) throw new HttpError(502, "Invalid Linear options response");
    for (const value of connection.nodes) {
      const node = object(value);
      if (typeof node.id !== "string" || typeof node.name !== "string") throw new HttpError(502, "Invalid Linear option");
      result.push({ id: node.id, name: node.name });
    }
    const info = object(connection.pageInfo);
    if (info.hasNextPage === false) return result;
    if (info.hasNextPage !== true || typeof info.endCursor !== "string" || !info.endCursor || info.endCursor === after) throw new HttpError(502, "Invalid Linear pagination");
    after = info.endCursor;
  }
  throw new HttpError(422, "Linear options exceed 1000 items. Narrow the selected team.");
}
export async function linearOptions(env: Env, org: string, selectedTeam?: string | null): Promise<LinearOptions> {
  const token = await accessToken(env, org, "linear");
  const teams = await optionsPage(token, "teams");
  if (selectedTeam && !teams.some(team => team.id === selectedTeam)) throw new HttpError(400, "Selected Linear team is not accessible");
  const projects = await optionsPage(token, "projects", selectedTeam ?? undefined);
  const assignees = await optionsPage(token, "users", selectedTeam ?? undefined);
  const labels = await optionsPage(token, "issueLabels", selectedTeam ?? undefined);
  return { teams, projects, assignees, labels };
}
export async function verifyDestination(env: Env, org: string, destination: Destination): Promise<void> {
  if (!destination.teamId) throw new HttpError(409, "Choose a Linear team in settings first");
  const options = await linearOptions(env, org, destination.teamId);
  if (destination.projectId && !options.projects.some(p => p.id === destination.projectId) || destination.assigneeId && !options.assignees.some(p => p.id === destination.assigneeId) || destination.labelIds.some(id => !options.labels.some(p => p.id === id))) throw new HttpError(409, "Linear destination no longer belongs to the selected team. Update settings.");
}
interface ExportRow { status: "pending" | "succeeded" | "failed" | "unknown"; issue_url: string | null; lease_until: number }
export async function exportStatuses(env: Env, org: string, meetingId: string, generation: number, revision = 0, includeOperationKeys = false): Promise<Array<{ actionIndex: number; status: string; issueUrl?: string; operationKey?: string }>> {
  await env.JOBS.prepare("UPDATE linear_exports SET status = 'unknown' WHERE organization_id = ? AND meeting_id = ? AND generation = ? AND revision = ? AND status = 'pending' AND lease_until <= ?")
    .bind(org, meetingId, generation, revision, Date.now()).run();
  const rows = await env.JOBS.prepare("SELECT action_index, status, issue_url FROM linear_exports WHERE organization_id = ? AND meeting_id = ? AND generation = ? AND revision = ? ORDER BY action_index")
    .bind(org, meetingId, generation, revision).all<{ action_index: number; status: string; issue_url: string | null }>();
  return rows.results.map(row => ({ actionIndex: row.action_index, status: row.status, ...(row.issue_url ? { issueUrl: row.issue_url } : {}), ...(includeOperationKeys && row.status === "unknown" ? { operationKey: approvalKey(org, meetingId, generation, row.action_index, revision) } : {}) }));
}
export async function approveAction(env: Env, org: string, meetingId: string, actionIndex: number, expectedGeneration: number, retryFailed = false, actorId?: string, expectedRevision = 0): Promise<{ status: string; issueUrl?: string }> {
  const meeting = await getMeeting(env, org, meetingId);
  await requireCurrentExportRevision(env, org, meetingId, meeting.generation, expectedRevision, actorId);
  if (!Number.isSafeInteger(expectedGeneration) || expectedGeneration !== meeting.generation) throw new HttpError(409, "Meeting generation changed. Reload and review the action again.");
  const key = approvalKey(org, meetingId, meeting.generation, actionIndex, expectedRevision);
  await env.JOBS.prepare("UPDATE linear_exports SET status = 'unknown' WHERE operation_key = ? AND status = 'pending' AND lease_until <= ?").bind(key, Date.now()).run();
  const existing = await env.JOBS.prepare("SELECT status, issue_url, lease_until FROM linear_exports WHERE operation_key = ?").bind(key).first<ExportRow>();
  if (existing && !(retryFailed && existing.status === "failed")) {
    await requireCurrentExportRevision(env, org, meetingId, meeting.generation, expectedRevision, actorId);
    return { status: existing.status, ...(existing.issue_url ? { issueUrl: existing.issue_url } : {}) };
  }
  const { transcript, summary } = await currentExportNotes(env, org, meeting, expectedRevision, actorId);
  if (!transcript || !summary) throw new HttpError(409, "Meeting summary is not ready");
  if (!Number.isSafeInteger(actionIndex) || actionIndex < 0 || actionIndex >= summary.actions.length) throw new HttpError(404, "Action not found");
  const installation = await env.JOBS.prepare("SELECT version FROM oauth_connections WHERE organization_id = ? AND provider = 'linear'").bind(org).first<{ version: string }>();
  if (!installation) throw new HttpError(409, "Connect Linear first");
  const destination = (await settings(env, org)).linear;
  await verifyDestination(env, org, destination);
  let input: LinearInput;
  try { input = safeLinearInput(true, summary.actions[actionIndex], transcript.segments.map(segment => segment.id), {
    teamId: destination.teamId!, ...(destination.projectId ? { projectId: destination.projectId } : {}), ...(destination.assigneeId ? { assigneeId: destination.assigneeId } : {}), labelIds: destination.labelIds,
  }); } catch { throw new HttpError(400, "Action lacks valid transcript evidence or destination"); }
  const token = await accessToken(env, org, "linear");
  const claim = crypto.randomUUID();
  const now = Date.now();
  const claimed = await env.JOBS.prepare(`INSERT INTO linear_exports (operation_key, organization_id, meeting_id, generation, revision, action_index, status, claim_id, lease_until, created_at)
    SELECT ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ? WHERE EXISTS (SELECT 1 FROM meeting_heads h JOIN meeting_jobs j
      ON j.organization_id = h.organization_id AND j.meeting_id = h.meeting_id AND j.generation = h.generation
      WHERE h.organization_id = ? AND h.meeting_id = ? AND h.generation = ? AND h.tombstoned = 0 AND j.tombstoned = 0 AND j.state = 'ready'
        AND NOT EXISTS (SELECT 1 FROM deleted_meetings d WHERE d.organization_id = h.organization_id AND d.meeting_id = h.meeting_id))
    AND ${EXPORT_REVISION_MATCH}
    AND EXISTS (SELECT 1 FROM oauth_connections WHERE organization_id = ? AND provider = 'linear' AND version = ?)
    ${actorId ? `AND EXISTS (SELECT 1 FROM memberships WHERE organization_id = ? AND user_id = ? AND role IN ${retryFailed ? "('owner', 'admin')" : "('owner', 'admin', 'member')"})` : ""}
    ON CONFLICT (operation_key) DO UPDATE SET status = 'pending', claim_id = excluded.claim_id, lease_until = excluded.lease_until
      WHERE linear_exports.status = 'failed' AND ? = 1`).bind(key, org, meetingId, meeting.generation, expectedRevision, actionIndex, claim, now + 60_000, now, org, meetingId, meeting.generation, org, meetingId, meeting.generation, expectedRevision, org, installation.version, ...(actorId ? [org, actorId] : []), retryFailed ? 1 : 0).run();
  if (claimed.meta.changes !== 1) {
    const row = await env.JOBS.prepare("SELECT status, issue_url FROM linear_exports WHERE operation_key = ?").bind(key).first<ExportRow>();
    if (!row) throw new HttpError(409, "Meeting changed before approval. Reload it.");
    await requireCurrentExportRevision(env, org, meetingId, meeting.generation, expectedRevision, actorId);
    return { status: row.status, ...(row.issue_url ? { issueUrl: row.issue_url } : {}) };
  }
  await requireCurrentExportRevision(env, org, meetingId, meeting.generation, expectedRevision, actorId);
  try {
    const data = await graphql(token, "mutation ApproveAction($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { id url } } }", { input }, true);
    // A transport success with an unreadable payload is an unknown outcome, never a retryable failure.
    let payload: Record<string, unknown>;
    try { payload = object(data.issueCreate); } catch { throw new AmbiguousWrite("Invalid issue result"); }
    if (payload.success === false && !payload.issue) {
      await env.JOBS.prepare("UPDATE linear_exports SET status = 'failed' WHERE operation_key = ? AND claim_id = ? AND status = 'pending'").bind(key, claim).run();
      return { status: "failed" };
    }
    let issue: Record<string, unknown>;
    try { issue = object(payload.issue); } catch { throw new AmbiguousWrite("Invalid issue result"); }
    if (payload.success !== true || typeof issue.id !== "string" || typeof issue.url !== "string") throw new AmbiguousWrite("Invalid issue result");
    const issueUrl = new URL(issue.url);
    if (issueUrl.protocol !== "https:" || issueUrl.hostname !== "linear.app") throw new AmbiguousWrite("Invalid issue URL");
    const saved = await env.JOBS.prepare(`UPDATE linear_exports SET status = 'succeeded', issue_id = ?, issue_url = ? WHERE operation_key = ? AND claim_id = ? AND status = 'pending' AND lease_until > ?
      AND NOT EXISTS (SELECT 1 FROM deleted_meetings WHERE organization_id = ? AND meeting_id = ?)
      AND EXISTS (SELECT 1 FROM meeting_heads WHERE organization_id = ? AND meeting_id = ? AND generation = ? AND tombstoned = 0)
      AND ${EXPORT_REVISION_MATCH}
      ${actorId ? "AND EXISTS (SELECT 1 FROM memberships WHERE organization_id = ? AND user_id = ? AND role IN ('owner', 'admin', 'member'))" : ""}`)
      .bind(issue.id, issueUrl.href, key, claim, Date.now(), org, meetingId, org, meetingId, meeting.generation, org, meetingId, meeting.generation, expectedRevision, ...(actorId ? [org, actorId] : [])).run();
    if (saved.meta.changes !== 1) {
      // Keep the issue locator for reconciliation without republishing success on an expired claim.
      await env.JOBS.prepare(`UPDATE linear_exports SET status = 'unknown', issue_id = ?, issue_url = ?
        WHERE operation_key = ? AND claim_id = ? AND status IN ('pending', 'unknown')
        AND NOT EXISTS (SELECT 1 FROM deleted_meetings WHERE organization_id = ? AND meeting_id = ?)`)
        .bind(issue.id, issueUrl.href, key, claim, org, meetingId).run();
      return { status: "unknown" };
    }
    return { status: "succeeded", issueUrl: issueUrl.href };
  } catch (error) {
    const status = error instanceof HttpError ? "failed" : "unknown";
    await env.JOBS.prepare("UPDATE linear_exports SET status = ? WHERE operation_key = ? AND claim_id = ? AND status = 'pending'").bind(status, key, claim).run();
    return { status };
  }
}
