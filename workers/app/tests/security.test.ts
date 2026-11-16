import assert from "node:assert/strict";
import test from "node:test";
import {
  approvalKey, authorizeMembership, resolveSettings, safeLinearInput, validateSummarySettings,
  type Action, type LinearDestination, type Session, type SummarySettings,
} from "../src/security.ts";

const settings: SummarySettings = {
  model: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
  prompt: "Summarize only supported decisions and actions.",
  language: "English",
};
const action: Action = { text: "Publish the release notes", evidence: ["s1"], owner: null, due: null };
const destination: LinearDestination = { teamId: "12345678-1234-4234-8234-123456789abc" };

// Sessions come from verified server state, never from request-body identity fields.
test("same-organization membership permits reads and approvals but only owners and admins configure", () => {
  for (const role of ["owner", "admin", "member"] as const) {
    const session: Session = { userId: "user1", organizationId: "org1", role };
    assert.equal(authorizeMembership(session, "org1", "read"), true, role);
    assert.equal(authorizeMembership(session, "org1", "approve"), true, role);
    assert.equal(authorizeMembership(session, "org1", "configure"), role !== "member", role);
  }
});

test("missing sessions and cross-organization members cannot read, configure, or approve", () => {
  for (const operation of ["read", "configure", "approve"] as const) {
    assert.equal(authorizeMembership(null, "org1", operation), false);
    for (const role of ["owner", "admin", "member"] as const) {
      assert.equal(authorizeMembership({ userId: "user1", organizationId: "org1", role }, "org2", operation), false);
    }
  }
});

test("summary settings accept the allowed model and inclusive prompt and language limits", () => {
  assert.deepEqual(validateSummarySettings(settings), settings);
  const boundary = { ...settings, prompt: "p".repeat(8000), language: "l".repeat(40) };
  assert.deepEqual(validateSummarySettings(boundary), boundary);
});

test("summary settings reject unsupported models, invalid bounds, missing fields, and unknown fields", () => {
  const { language: _language, ...missingLanguage } = settings;
  for (const invalid of [
    null, [], "settings", missingLanguage,
    { ...settings, model: "@cf/other/model" },
    { ...settings, prompt: "" }, { ...settings, prompt: "   " }, { ...settings, prompt: "p".repeat(8001) },
    { ...settings, language: "" }, { ...settings, language: "   " }, { ...settings, language: "l".repeat(41) },
    { ...settings, prompt: 42 }, { ...settings, language: null },
    { ...settings, organizationId: "org2" },
  ]) assert.throws(() => validateSummarySettings(invalid));
});

test("settings inherit defaults per field without mutation and reject invalid partial overrides", () => {
  assert.deepEqual(resolveSettings(settings, null), settings);
  assert.deepEqual(resolveSettings(settings, {}), settings);
  for (const override of [{ prompt: "Use concise prose." }, { language: "French" }, { model: settings.model }]) {
    const before = structuredClone(settings);
    const overrideBefore = structuredClone(override);
    assert.deepEqual(resolveSettings(settings, override), { ...settings, ...override });
    assert.deepEqual(settings, before);
    assert.deepEqual(override, overrideBefore);
  }
  for (const override of [
    { model: "unsupported" }, { prompt: "" }, { prompt: "p".repeat(8001) },
    { language: "l".repeat(41) }, { language: null }, { extra: true },
  ]) assert.throws(() => resolveSettings(settings, override as unknown as Partial<SummarySettings>));
  assert.throws(() => resolveSettings({ ...settings, model: "unsupported" }, null));
});

test("approval keys are stable for duplicate approval and distinct for each scoped action", () => {
  const key = approvalKey("org1", "meeting1", 1, 0);
  assert.equal(typeof key, "string");
  assert.ok(key.length > 0);
  assert.equal(approvalKey("org1", "meeting1", 1, 0), key);
  const keys = [key, approvalKey("org2", "meeting1", 1, 0), approvalKey("org1", "meeting2", 1, 0),
    approvalKey("org1", "meeting1", 2, 0), approvalKey("org1", "meeting1", 1, 1),
    approvalKey("org1-meeting1", "meeting2", 1, 0), approvalKey("org1", "meeting1-meeting2", 1, 0)];
  assert.equal(new Set(keys).size, keys.length);
});

test("approval keys reject unsafe identifiers, nonpositive generations, and invalid action indexes", () => {
  for (const id of ["", "../org", "a/b", "a?b", "a#b", "a\nb", " a", "a".repeat(129)]) {
    assert.throws(() => approvalKey(id, "meeting1", 1, 0));
    assert.throws(() => approvalKey("org1", id, 1, 0));
  }
  for (const generation of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => approvalKey("org1", "meeting1", generation, 0));
  }
  for (const index of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => approvalKey("org1", "meeting1", 1, index));
  }
});

test("Linear input requires explicit approval even for otherwise valid evidence and destination", () => {
  assert.throws(() => safeLinearInput(false, action, ["s1"], destination));
});

test("Linear input rejects actions with missing or unknown transcript evidence", () => {
  for (const evidence of [[], ["unknown"], ["s1", "unknown"]]) {
    assert.throws(() => safeLinearInput(true, { ...action, evidence }, ["s1"], destination));
  }
  assert.throws(() => safeLinearInput(true, action, [], destination));
  assert.throws(() => safeLinearInput(true, action, ["s1"], { teamId: "" }));
});

test("approved Linear input is minimal, preserves explicit destination, and invents no owner or due date", () => {
  const before = structuredClone({ action, destination });
  const input = safeLinearInput(true, action, ["s1"], destination);
  assert.equal(input.title, action.text);
  assert.equal(input.teamId, destination.teamId);
  assert.equal(typeof input.description, "string");
  assert.ok(input.description.includes("s1"));
  assert.deepEqual(Object.keys(input).sort(), ["description", "teamId", "title"]);
  assert.deepEqual({ action, destination }, before);

  const namedOwner = { ...action, owner: "Sam" };
  assert.equal(Object.hasOwn(safeLinearInput(true, namedOwner, ["s1"], destination), "assigneeId"), false);
  const explicit: LinearDestination = {
    ...destination,
    projectId: "22345678-1234-4234-8234-123456789abc",
    assigneeId: "32345678-1234-4234-8234-123456789abc",
    labelIds: ["42345678-1234-4234-8234-123456789abc"],
  };
  const assigned = safeLinearInput(true, namedOwner, ["s1"], explicit);
  assert.equal(assigned.projectId, explicit.projectId);
  assert.equal(assigned.assigneeId, explicit.assigneeId);
  assert.deepEqual(assigned.labelIds, explicit.labelIds);
  assert.equal(Object.hasOwn(assigned, "dueDate"), false);
  assert.deepEqual(Object.keys(assigned).sort(), ["assigneeId", "description", "labelIds", "projectId", "teamId", "title"]);
});
