import { HttpError, object } from "./runtime.ts";
import type { Env } from "./runtime.ts";
import { knownReadOnlyTool } from "./mcp.ts";

export async function requireApprovedTools(env: Env, org: string, names: string[]): Promise<void> {
  if (!names.length) return;
  const row = await env.JOBS.prepare(`SELECT a.tools_json FROM assistant_tool_approvals a
    JOIN oauth_connections c ON c.organization_id = a.organization_id AND c.provider = 'linear' AND c.version = a.connection_version AND c.mcp_enabled = 1
    JOIN memberships m ON m.organization_id = a.organization_id AND m.user_id = a.approved_by AND m.role IN ('owner', 'admin')
    WHERE a.organization_id = ? AND a.approval_version = (SELECT MAX(approval_version) FROM assistant_tool_approvals WHERE organization_id = ?)`)
    .bind(org, org).first<{ tools_json: string }>();
  if (!row || !names.every(name => (JSON.parse(row.tools_json) as Array<{ name: string }>).some(tool => tool.name === name))) throw new HttpError(400, "Assistant tools require current workspace approval");
}

export interface AssistantSettings {
  notesEnabled: boolean;
  liveEnabled: boolean;
  livePrompt: string;
  audience: "private" | "meeting";
  toolNames: string[];
}
export const DEFAULT_ASSISTANT: AssistantSettings = {
  notesEnabled: true, liveEnabled: false,
  livePrompt: "Answer explicit questions concisely using supported meeting context. Say when the answer is unknown.",
  audience: "private", toolNames: [],
};
const FIELDS = ["notesEnabled", "liveEnabled", "livePrompt", "audience", "toolNames"] as const;

export function validateAssistant(value: unknown): AssistantSettings {
  const v = object(value);
  if (Object.keys(v).length !== FIELDS.length || Object.keys(v).some(key => !FIELDS.includes(key as typeof FIELDS[number])) ||
    typeof v.notesEnabled !== "boolean" || typeof v.liveEnabled !== "boolean" ||
    typeof v.livePrompt !== "string" || !v.livePrompt.trim() || v.livePrompt.length > 8000 ||
    (v.audience !== "private" && v.audience !== "meeting") || !Array.isArray(v.toolNames) || v.toolNames.length > 16 ||
    v.toolNames.some(name => typeof name !== "string" || !knownReadOnlyTool(name)) || new Set(v.toolNames).size !== v.toolNames.length ||
    new TextEncoder().encode(JSON.stringify(v)).byteLength > 12_000) throw new HttpError(400, "Invalid assistant settings");
  return { notesEnabled: v.notesEnabled, liveEnabled: v.liveEnabled, livePrompt: v.livePrompt, audience: v.audience, toolNames: [...v.toolNames] as string[] };
}

export function assistantOverride(value: unknown, current: Partial<AssistantSettings>, defaults: AssistantSettings): Partial<AssistantSettings> {
  if (value === null) return {};
  const v = object(value);
  if (Object.keys(v).some(key => !FIELDS.includes(key as typeof FIELDS[number]))) throw new HttpError(400, "Invalid assistant override");
  const result: Record<string, unknown> = { ...current };
  for (const key of FIELDS) {
    if (v[key] === null) delete result[key];
    else if (Object.hasOwn(v, key)) result[key] = v[key];
  }
  const resolved = validateAssistant({ ...defaults, ...result });
  if (resolved.toolNames.some(name => !defaults.toolNames.includes(name))) throw new HttpError(400, "Meeting tools cannot expand workspace tools");
  return result as Partial<AssistantSettings>;
}
