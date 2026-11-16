export interface Session { userId: string; organizationId: string; role: "owner" | "admin" | "member" }
export type Operation = "read" | "configure" | "approve";
export interface SummarySettings { model: string; prompt: string; language: string }
export interface Action { text: string; evidence: string[]; owner: string | null; due: string | null }
export interface LinearDestination { teamId: string; projectId?: string; assigneeId?: string; labelIds?: string[] }
export interface LinearInput extends LinearDestination { title: string; description: string; dueDate?: string }
export const SUMMARY_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
export const DEFAULT_SETTINGS: SummarySettings = { model: SUMMARY_MODEL, prompt: "Summarize supported decisions and action items concisely.", language: "English" };
export function authorizeMembership(session: Session | null, organizationId: string, operation: Operation): boolean {
  return !!session && session.organizationId === organizationId && ["owner", "admin", "member"].includes(session.role) &&
    (operation === "read" || operation === "approve" || operation === "configure" && session.role !== "member");
}
export function validateSummarySettings(value: unknown): SummarySettings {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid summary settings");
  const v = value as Record<string, unknown>;
  if (Object.keys(v).some(key => !["model", "prompt", "language"].includes(key)) || v.model !== SUMMARY_MODEL ||
    typeof v.prompt !== "string" || !v.prompt.trim() || v.prompt.length > 8000 || typeof v.language !== "string" || !v.language.trim() || v.language.length > 40) throw new Error("Invalid summary settings");
  if (new TextEncoder().encode(JSON.stringify({ prompt: v.prompt, language: v.language })).byteLength > 12_000) throw new Error("Summary preferences exceed the encoded context budget");
  return { model: v.model, prompt: v.prompt, language: v.language };
}
export function resolveSettings(defaults: SummarySettings, override: Partial<SummarySettings> | null): SummarySettings {
  validateSummarySettings(defaults);
  if (override !== null && (typeof override !== "object" || Array.isArray(override))) throw new Error("Invalid summary override");
  return validateSummarySettings({ ...defaults, ...override });
}
export function approvalKey(organizationId: string, meetingId: string, generation: number, actionIndex: number, revision = 0): string {
  const validId = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
  if (!validId.test(organizationId) || !validId.test(meetingId) || !Number.isSafeInteger(generation) || generation < 1 || !Number.isSafeInteger(actionIndex) || actionIndex < 0) throw new Error("Invalid approval identity");
  if (!Number.isSafeInteger(revision) || revision < 0) throw new Error("Invalid approval revision");
  return JSON.stringify(revision === 0 ? [organizationId, meetingId, generation, actionIndex] : [organizationId, meetingId, generation, actionIndex, revision]);
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function safeLinearInput(approved: boolean, action: Action, transcriptIds: string[], destination: LinearDestination): LinearInput {
  if (approved !== true || !action || typeof action.text !== "string" || !action.text.trim() || action.text.length > 10_000 ||
    !Array.isArray(action.evidence) || !action.evidence.length || action.evidence.some(id => typeof id !== "string" || !transcriptIds.includes(id)) ||
    !destination || !UUID.test(destination.teamId) || [destination.projectId, destination.assigneeId].some(id => id !== undefined && !UUID.test(id)) ||
    (destination.labelIds !== undefined && (!Array.isArray(destination.labelIds) || destination.labelIds.length > 50 || destination.labelIds.some(id => !UUID.test(id))))) throw new Error("Invalid approval evidence or Linear destination");
  return { title: action.text.slice(0, 255), description: `${action.text}\n\nTranscript evidence: ${action.evidence.join(", ")}`,
    teamId: destination.teamId, ...(destination.projectId ? { projectId: destination.projectId } : {}),
    ...(destination.assigneeId ? { assigneeId: destination.assigneeId } : {}), ...(destination.labelIds ? { labelIds: [...destination.labelIds] } : {}) };
}
