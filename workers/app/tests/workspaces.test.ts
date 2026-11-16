import assert from "node:assert/strict";
import test from "node:test";
import {
  assertTransfer, canManageWorkspace, validateInvite, validateWorkspaceName,
} from "../src/workspace-policy.ts";
import type { OwnershipTransfer } from "../src/workspace-policy.ts";
import type { Session } from "../src/security.ts";

const transfer: OwnershipTransfer = {
  actorId: "owner1", ownerId: "owner1", targetId: "member1", targetIsMember: true, isPersonal: false,
};

test("only the current workspace owner can manage invitations and ownership", () => {
  for (const role of ["owner", "admin", "member"] as const) {
    const session: Session = { userId: "user1", organizationId: "workspace1", role };
    assert.equal(canManageWorkspace(session, "workspace1"), role === "owner", role);
  }
});

test("missing sessions and owners of another workspace cannot manage a workspace", () => {
  assert.equal(canManageWorkspace(null, "workspace1"), false);
  for (const role of ["owner", "admin", "member"] as const) {
    assert.equal(canManageWorkspace({ userId: "user1", organizationId: "workspace1", role }, "workspace2"), false, role);
  }
});

test("invitations normalize email whitespace and case and preserve admin or member roles", () => {
  for (const role of ["admin", "member"] as const) {
    assert.deepEqual(validateInvite({ email: "  Person+Team@Example.COM  ", role }), { email: "person+team@example.com", role });
  }
});

test("invitations reject malformed emails, owner grants, missing fields, and unknown fields", () => {
  const invite = { email: "person@example.com", role: "member" };
  for (const invalid of [
    null, [], "invite", {}, { email: invite.email }, { role: invite.role },
    { ...invite, email: null }, { ...invite, email: 42 }, { ...invite, email: "" },
    { ...invite, email: "   " }, { ...invite, email: "person" }, { ...invite, email: "person@" },
    { ...invite, email: "@example.com" }, { ...invite, email: "person@@example.com" },
    { ...invite, email: "per son@example.com" }, { ...invite, email: "person@example.com\nother@example.com" },
    { ...invite, role: "owner" }, { ...invite, role: "viewer" }, { ...invite, role: null },
    { ...invite, organizationId: "workspace2" },
  ]) assert.throws(() => validateInvite(invalid));
});

test("owners can transfer shared or personal workspaces to another existing member", () => {
  for (const isPersonal of [false, true]) {
    assert.doesNotThrow(() => assertTransfer({ ...transfer, isPersonal }));
  }
});

test("ownership transfer rejects nonowners, self transfer, and nonmembers", () => {
  for (const isPersonal of [false, true]) {
    for (const invalid of [
      { ...transfer, actorId: "admin1" },
      { ...transfer, targetId: transfer.ownerId },
      { ...transfer, targetIsMember: false },
    ]) assert.throws(() => assertTransfer({ ...invalid, isPersonal }));
  }
});

test("workspace names are trimmed and allow one through eighty characters", () => {
  assert.equal(validateWorkspaceName("  Team workspace  "), "Team workspace");
  assert.equal(validateWorkspaceName(" x "), "x");
  assert.equal(validateWorkspaceName(`  ${"n".repeat(80)}  `), "n".repeat(80));
});

test("workspace names reject nonstrings, blank values, and more than eighty trimmed characters", () => {
  for (const invalid of [null, undefined, 42, {}, [], "", " \t\n ", "n".repeat(81), ` ${"n".repeat(81)} `]) {
    assert.throws(() => validateWorkspaceName(invalid));
  }
});
