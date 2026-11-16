import { DEFAULT_SETTINGS, resolveSettings, validateSummarySettings } from "./security.ts";
import type { SummarySettings } from "./security.ts";
import { HttpError, object } from "./runtime.ts";
import type { Env } from "./runtime.ts";
import { assistantOverride, DEFAULT_ASSISTANT, requireApprovedTools, validateAssistant } from "./assistant-policy.ts";
import type { AssistantSettings } from "./assistant-policy.ts";
import { validateChannel } from "./slack.ts";
export interface Destination { teamId: string | null; projectId: string | null; assigneeId: string | null; labelIds: string[] }
export interface Settings extends SummarySettings { linear: Destination; assistant: AssistantSettings; slackChannel: string | null }
type MeetingOverride = Partial<SummarySettings> & { assistant?: Partial<AssistantSettings> };
const EMPTY_DESTINATION: Destination = { teamId: null, projectId: null, assigneeId: null, labelIds: [] };
export function destination(value: unknown): Destination {
  const v = object(value);
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (Object.keys(v).some(k => !["teamId", "projectId", "assigneeId", "labelIds"].includes(k)) ||
    [v.teamId, v.projectId, v.assigneeId].some(id => id !== null && id !== undefined && (typeof id !== "string" || !uuid.test(id))) ||
    !Array.isArray(v.labelIds) || v.labelIds.length > 50 || v.labelIds.some(id => typeof id !== "string" || !uuid.test(id))) throw new HttpError(400, "Invalid Linear destination");
  return { teamId: v.teamId as string ?? null, projectId: v.projectId as string ?? null, assigneeId: v.assigneeId as string ?? null, labelIds: [...new Set(v.labelIds as string[])] };
}
export async function settings(env: Env, org: string): Promise<Settings> {
  const row = await env.JOBS.prepare("SELECT model, prompt, language, linear_json, slack_channel FROM organization_settings WHERE organization_id = ?").bind(org).first<SummarySettings & { linear_json: string; slack_channel: string | null }>();
  const assistantRow = await env.JOBS.prepare("SELECT settings_json FROM assistant_workspace_settings WHERE organization_id = ?").bind(org).first<{ settings_json: string }>();
  const assistant = assistantRow ? validateAssistant(JSON.parse(assistantRow.settings_json)) : { ...DEFAULT_ASSISTANT, toolNames: [] };
  const slackChannel = row?.slack_channel && /^[CG][A-Z0-9]{2,63}$/.test(row.slack_channel) ? row.slack_channel : null;
  return row ? { ...validateSummarySettings({ model: row.model, prompt: row.prompt, language: row.language }), linear: destination(JSON.parse(row.linear_json)), assistant, slackChannel } : { ...DEFAULT_SETTINGS, linear: { ...EMPTY_DESTINATION, labelIds: [] }, assistant, slackChannel };
}
export async function saveSettings(env: Env, org: string, value: unknown): Promise<void> {
  const v = object(value);
  if (Object.keys(v).some(k => !["model", "prompt", "language", "linear", "assistant", "slackChannel"].includes(k))) throw new HttpError(400, "Unknown settings field");
  // An omitted key preserves the stored channel inside the UPSERT itself; copying a previously
  // read value here would let a concurrent admin re-pin be silently reverted by an older save.
  const preserveSlackChannel = !Object.hasOwn(v, "slackChannel");
  const slackChannel = preserveSlackChannel || v.slackChannel === null || v.slackChannel === undefined ? null : validateChannel(v.slackChannel);
  const assistant = Object.hasOwn(v, "assistant") ? validateAssistant(v.assistant) : undefined;
  if (assistant) await requireApprovedTools(env, org, assistant.toolNames);
  let summary: SummarySettings;
  try { summary = validateSummarySettings({ model: v.model, prompt: v.prompt, language: v.language }); }
  catch { throw new HttpError(400, "Choose the allowed model, a prompt of 1-8000 characters, and a language of 1-40 characters"); }
  const linearValue = object(v.linear);
  const { mcpEnabled, ...destinationValue } = linearValue;
  if (mcpEnabled !== undefined && typeof mcpEnabled !== "boolean") throw new HttpError(400, "mcpEnabled must be boolean");
  const linear = destination(destinationValue);
  if (mcpEnabled !== undefined) {
    const connection = await env.JOBS.prepare("SELECT version FROM oauth_connections WHERE organization_id = ? AND provider = 'linear'")
      .bind(org).first<{ version: string }>();
    if (!connection && mcpEnabled) throw new HttpError(409, "Connect Linear before enabling MCP");
    if (connection) {
      const result = await env.JOBS.prepare("UPDATE oauth_connections SET mcp_enabled = ?, mcp_status = 'untested' WHERE organization_id = ? AND provider = 'linear' AND version = ?")
        .bind(mcpEnabled ? 1 : 0, org, connection.version).run();
      if (result.meta.changes !== 1) throw new HttpError(409, "Linear connection changed while saving settings. Reload and try again.");
    }
  }
  const writes = [env.JOBS.prepare(`INSERT INTO organization_settings (organization_id, model, prompt, language, linear_json, slack_channel) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (organization_id) DO UPDATE SET model = excluded.model, prompt = excluded.prompt, language = excluded.language, linear_json = excluded.linear_json,
    slack_channel = CASE WHEN ? = 1 THEN organization_settings.slack_channel ELSE excluded.slack_channel END`)
    .bind(org, summary.model, summary.prompt, summary.language, JSON.stringify(linear), slackChannel, preserveSlackChannel ? 1 : 0)];
  if (assistant) writes.push(env.JOBS.prepare(`INSERT INTO assistant_workspace_settings (organization_id, settings_json) VALUES (?, ?)
    ON CONFLICT (organization_id) DO UPDATE SET settings_json = excluded.settings_json, version = version + 1`)
    .bind(org, JSON.stringify(assistant)));
  await env.JOBS.batch(writes);
}
export async function meetingSettings(env: Env, org: string, id: string): Promise<{ effectiveSettings: SummarySettings & { assistant: AssistantSettings }; overrideSettings: MeetingOverride | null }> {
  const defaults = await settings(env, org);
  const row = await env.JOBS.prepare("SELECT model, prompt, language FROM meeting_settings WHERE organization_id = ? AND meeting_id = ?").bind(org, id).first<{ model: string | null; prompt: string | null; language: string | null }>();
  const summaryOverride = row ? Object.fromEntries(Object.entries(row).filter(([, value]) => value !== null)) as Partial<SummarySettings> : null;
  const assistantRow = await env.JOBS.prepare("SELECT settings_json FROM assistant_meeting_settings WHERE organization_id = ? AND meeting_id = ?").bind(org, id).first<{ settings_json: string }>();
  const assistant = assistantRow ? assistantOverride(JSON.parse(assistantRow.settings_json), {}, defaults.assistant) : {};
  const override: MeetingOverride | null = Object.keys(assistant).length ? { ...summaryOverride, assistant } : summaryOverride;
  return { effectiveSettings: { ...resolveSettings({ model: defaults.model, prompt: defaults.prompt, language: defaults.language }, summaryOverride), assistant: validateAssistant({ ...defaults.assistant, ...assistant }) }, overrideSettings: override };
}
export async function saveMeetingSettings(env: Env, org: string, id: string, value: unknown): Promise<void> {
  const v = object(value);
  if (Object.keys(v).some(k => !["model", "prompt", "language", "assistant"].includes(k))) throw new HttpError(400, "Unknown override field");
  const current = (await meetingSettings(env, org, id)).overrideSettings ?? {};
  const { assistant: currentAssistant, ...override } = current;
  for (const key of ["model", "prompt", "language"] as const) {
    if (v[key] === null) delete override[key];
    else if (Object.hasOwn(v, key)) override[key] = v[key] as string;
  }
  const defaults = await settings(env, org);
  try { resolveSettings({ model: defaults.model, prompt: defaults.prompt, language: defaults.language }, override); }
  catch { throw new HttpError(400, "Invalid summary override"); }
  const assistant = Object.hasOwn(v, "assistant") ? assistantOverride(v.assistant, currentAssistant ?? {}, defaults.assistant) : undefined;
  if (assistant) await requireApprovedTools(env, org, assistant.toolNames ?? defaults.assistant.toolNames);
  const writes = [env.JOBS.prepare(`INSERT INTO meeting_settings (organization_id, meeting_id, model, prompt, language) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (organization_id, meeting_id) DO UPDATE SET model = excluded.model, prompt = excluded.prompt, language = excluded.language`)
    .bind(org, id, override.model ?? null, override.prompt ?? null, override.language ?? null)];
  if (assistant) writes.push(env.JOBS.prepare(`INSERT INTO assistant_meeting_settings (organization_id, meeting_id, settings_json) VALUES (?, ?, ?)
    ON CONFLICT (organization_id, meeting_id) DO UPDATE SET settings_json = excluded.settings_json, version = version + 1`)
    .bind(org, id, JSON.stringify(assistant)));
  await env.JOBS.batch(writes);
}
