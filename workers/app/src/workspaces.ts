import type { AuthSession } from "./auth.ts";
import { appOrigin, hash, HttpError, randomToken } from "./runtime.ts";
import type { Env } from "./runtime.ts";
import { assertTransfer, canManageWorkspace, validateInvite, validateWorkspaceName } from "./workspace-policy.ts";
function owner(auth: AuthSession, id: string): void {
  if (!canManageWorkspace(auth, id)) throw new HttpError(403, "Only the current workspace owner can manage members");
}
export async function listWorkspaces(env: Env, auth: AuthSession) {
  const rows = await env.JOBS.prepare(`SELECT o.id, o.name, m.role, CASE WHEN o.personal_user_id = ? THEN 1 ELSE 0 END AS personal
    FROM organizations o JOIN memberships m ON m.organization_id = o.id WHERE m.user_id = ? ORDER BY o.name, o.id`)
    .bind(auth.userId, auth.userId).all<{ id: string; name: string; role: string; personal: number }>();
  return { workspaces: rows.results.map(row => ({ ...row, personal: !!row.personal })), currentWorkspaceId: auth.organizationId };
}
export async function createWorkspace(env: Env, auth: AuthSession, name: unknown) {
  let validated: string;
  try { validated = validateWorkspaceName(name); } catch { throw new HttpError(400, "Workspace name must be 1-80 characters"); }
  const id = crypto.randomUUID();
  await env.JOBS.batch([
    env.JOBS.prepare("INSERT INTO organizations (id, name) VALUES (?, ?)").bind(id, validated),
    env.JOBS.prepare("INSERT INTO memberships (organization_id, user_id, role) VALUES (?, ?, 'owner')").bind(id, auth.userId),
  ]);
  return { workspace: { id, name: validated, role: "owner", personal: false } };
}
export async function switchWorkspace(env: Env, auth: AuthSession, id: string) {
  const csrfToken = randomToken();
  const updated = await env.JOBS.prepare(`UPDATE sessions SET organization_id = ?, csrf_token = ? WHERE token_hash = ? AND organization_id = ? AND expires_at > ?
    AND EXISTS (SELECT 1 FROM memberships WHERE organization_id = ? AND user_id = sessions.user_id)`)
    .bind(id, csrfToken, auth.tokenHash, auth.organizationId, Date.now(), id).run();
  if (updated.meta.changes !== 1) throw new HttpError(403, "Workspace membership required or session changed");
  return { switched: true, organizationId: id, csrfToken };
}
export async function listMembers(env: Env, auth: AuthSession, id: string) {
  owner(auth, id);
  const members = await env.JOBS.prepare("SELECT u.id, u.email, m.role FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.organization_id = ? ORDER BY u.email").bind(id).all<{ id: string; email: string; role: string }>();
  const invitations = await env.JOBS.prepare(`SELECT id, email, role, expires_at FROM workspace_invitations
    WHERE organization_id = ? AND revoked_at IS NULL AND accepted_by IS NULL AND expires_at > ? ORDER BY created_at DESC`).bind(id, Date.now()).all<{ id: string; email: string; role: string; expires_at: number }>();
  return { members: members.results, invitations: invitations.results.map(invite => ({ id: invite.id, email: invite.email, role: invite.role, expiresAt: invite.expires_at })) };
}
export async function inviteMember(env: Env, auth: AuthSession, id: string, value: unknown) {
  owner(auth, id);
  let invite;
  try { invite = validateInvite(value); } catch { throw new HttpError(400, "Provide a valid email and admin or member role"); }
  const existing = await env.JOBS.prepare("SELECT 1 AS present FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.organization_id = ? AND lower(u.email) = ?").bind(id, invite.email).first();
  if (existing) throw new HttpError(409, "That account is already a workspace member");
  const token = randomToken();
  const invitationId = crypto.randomUUID();
  const expiresAt = Date.now() + 7 * 86400_000;
  const result = await env.JOBS.prepare(`INSERT INTO workspace_invitations (id, organization_id, email, role, token_hash, created_by, created_at, expires_at)
    SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM memberships WHERE organization_id = ? AND user_id = ? AND role = 'owner')`)
    .bind(invitationId, id, invite.email, invite.role, await hash(token), auth.userId, Date.now(), expiresAt, id, auth.userId).run();
  if (result.meta.changes !== 1) throw new HttpError(403, "Workspace ownership changed");
  return { id: invitationId, email: invite.email, role: invite.role, expiresAt, inviteUrl: `${appOrigin(env)}/?invite=${token}`, emailSent: false };
}
export async function acceptInvitation(env: Env, auth: AuthSession, token: unknown) {
  if (typeof token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(token)) throw new HttpError(400, "Invalid invitation token");
  const tokenHash = await hash(token);
  const claim = crypto.randomUUID();
  const now = Date.now();
  await env.JOBS.batch([
    env.JOBS.prepare(`UPDATE workspace_invitations SET accepted_by = ?, accepted_at = ?, accepted_claim = ?
      WHERE token_hash = ? AND accepted_by IS NULL AND revoked_at IS NULL AND expires_at > ? AND lower(email) = lower(?)`)
      .bind(auth.userId, now, claim, tokenHash, now, auth.email),
    env.JOBS.prepare(`INSERT INTO memberships (organization_id, user_id, role)
      SELECT organization_id, accepted_by, role FROM workspace_invitations WHERE token_hash = ? AND accepted_claim = ?
      ON CONFLICT (organization_id, user_id) DO NOTHING`).bind(tokenHash, claim),
  ]);
  const accepted = await env.JOBS.prepare("SELECT organization_id FROM workspace_invitations WHERE token_hash = ? AND accepted_claim = ?").bind(tokenHash, claim).first<{ organization_id: string }>();
  if (!accepted) throw new HttpError(409, "Invitation expired, was already used, was revoked, or belongs to a different Google email");
  return { accepted: true, organizationId: accepted.organization_id };
}
export async function revokeInvitation(env: Env, auth: AuthSession, id: string, invitationId: string) {
  owner(auth, id);
  const result = await env.JOBS.prepare(`UPDATE workspace_invitations SET revoked_at = ? WHERE id = ? AND organization_id = ? AND accepted_by IS NULL
    AND EXISTS (SELECT 1 FROM memberships WHERE organization_id = ? AND user_id = ? AND role = 'owner')`)
    .bind(Date.now(), invitationId, id, id, auth.userId).run();
  if (result.meta.changes !== 1) throw new HttpError(404, "Pending invitation not found");
  return { revoked: true };
}
export async function removeMember(env: Env, auth: AuthSession, id: string, userId: string) {
  owner(auth, id);
  if (userId === auth.userId) throw new HttpError(400, "Transfer ownership before leaving a workspace");
  const result = await env.JOBS.prepare(`DELETE FROM memberships WHERE organization_id = ? AND user_id = ? AND role != 'owner'
    AND EXISTS (SELECT 1 FROM memberships actor WHERE actor.organization_id = ? AND actor.user_id = ? AND actor.role = 'owner')`)
    .bind(id, userId, id, auth.userId).run();
  if (result.meta.changes !== 1) throw new HttpError(404, "Removable member not found");
  return { removed: true };
}
export async function transferOwnership(env: Env, auth: AuthSession, id: string, userId: unknown) {
  owner(auth, id);
  if (typeof userId !== "string") throw new HttpError(400, "Choose an existing workspace member");
  const current = await env.JOBS.prepare(`SELECT o.personal_user_id, m.user_id AS owner_id,
    EXISTS (SELECT 1 FROM memberships target WHERE target.organization_id = o.id AND target.user_id = ?) AS target_member
    FROM organizations o JOIN memberships m ON m.organization_id = o.id AND m.role = 'owner' WHERE o.id = ?`)
    .bind(userId, id).first<{ personal_user_id: string | null; owner_id: string; target_member: number }>();
  if (!current) throw new HttpError(404, "Workspace not found");
  try { assertTransfer({ actorId: auth.userId, ownerId: current.owner_id, targetId: userId, targetIsMember: !!current.target_member, isPersonal: !!current.personal_user_id }); }
  catch { throw new HttpError(403, "Only the current owner can transfer to another existing member"); }
  const operationId = crypto.randomUUID();
  const replacementId = current.personal_user_id === auth.userId ? crypto.randomUUID() : null;
  const owns = "EXISTS (SELECT 1 FROM workspace_transfers WHERE id = ?)";
  await env.JOBS.batch([
    env.JOBS.prepare(`INSERT INTO workspace_transfers (id, organization_id, previous_owner, next_owner, replacement_personal_id, created_at)
      SELECT ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM memberships WHERE organization_id = ? AND user_id = ? AND role = 'owner')
      AND EXISTS (SELECT 1 FROM memberships WHERE organization_id = ? AND user_id = ?)
      AND EXISTS (SELECT 1 FROM organizations WHERE id = ? AND personal_user_id IS ?)`)
      .bind(operationId, id, auth.userId, userId, replacementId, Date.now(), id, auth.userId, id, userId, id, current.personal_user_id),
    env.JOBS.prepare(`DELETE FROM oauth_connections WHERE organization_id = ? AND ${owns}`).bind(id, operationId),
    env.JOBS.prepare(`UPDATE memberships SET role = 'admin' WHERE organization_id = ? AND user_id = ? AND ${owns}`).bind(id, auth.userId, operationId),
    env.JOBS.prepare(`UPDATE memberships SET role = 'owner' WHERE organization_id = ? AND user_id = ? AND ${owns}`).bind(id, userId, operationId),
    env.JOBS.prepare(`UPDATE organizations SET personal_user_id = NULL WHERE id = ? AND personal_user_id = ? AND ${owns}`).bind(id, auth.userId, operationId),
    env.JOBS.prepare(`INSERT INTO organizations (id, name, personal_user_id) SELECT ?, 'Personal workspace', ? WHERE ? IS NOT NULL AND ${owns}`)
      .bind(replacementId, auth.userId, replacementId, operationId),
    env.JOBS.prepare(`INSERT INTO memberships (organization_id, user_id, role) SELECT ?, ?, 'owner' WHERE ? IS NOT NULL AND ${owns}`)
      .bind(replacementId, auth.userId, replacementId, operationId),
  ]);
  const recorded = await env.JOBS.prepare("SELECT id FROM workspace_transfers WHERE id = ?").bind(operationId).first();
  if (!recorded) throw new HttpError(409, "Workspace changed during transfer. Reload members.");
  return { transferred: true, organizationId: id, replacementPersonalWorkspaceId: replacementId };
}
