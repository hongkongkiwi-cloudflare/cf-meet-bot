import type { Session } from "./security.ts";
export interface WorkspaceInvite { email: string; role: "admin" | "member" }
export interface OwnershipTransfer { actorId: string; ownerId: string; targetId: string; targetIsMember: boolean; isPersonal: boolean }
export function canManageWorkspace(session: Session | null, workspaceId: string): boolean {
  return !!session && session.organizationId === workspaceId && session.role === "owner";
}
export function validateInvite(value: unknown): WorkspaceInvite {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid invitation");
  const v = value as Record<string, unknown>;
  if (Object.keys(v).some(key => !["email", "role"].includes(key)) || typeof v.email !== "string" || !["admin", "member"].includes(v.role as string)) throw new Error("Invalid invitation");
  const email = v.email.trim().toLowerCase();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error("Invalid invitation email");
  return { email, role: v.role as WorkspaceInvite["role"] };
}
export function assertTransfer(value: OwnershipTransfer): void {
  if (!value.actorId || value.actorId !== value.ownerId || !value.targetId || value.targetId === value.ownerId || value.targetIsMember !== true) throw new Error("Invalid ownership transfer");
}
export function validateWorkspaceName(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.trim().length > 80) throw new Error("Invalid workspace name");
  return value.trim();
}
