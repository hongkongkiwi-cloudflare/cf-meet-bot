import assert from "node:assert/strict";
import test from "node:test";
import { getRetentionPolicy, requestMeetingDeletion } from "../src/meeting-governance.ts";
import type { GovernanceEnv } from "../src/meeting-governance.ts";
import type { AuthSession } from "../src/auth.ts";
const auth = { userId: "user", organizationId: "org", role: "owner", email: "owner@example.test", organizationName: "Workspace", tokenHash: "test-hash", csrfToken: "test-csrf" } as AuthSession;
function fixture() {
  const calls: string[] = [];
  const env: GovernanceEnv = {
    JOBS: { prepare() { const q = { bind() { return q; }, async first() { return null; }, async all() { return { results: [] }; }, async run() { return { meta: { changes: 0 } }; } }; return q; }, async batch() { return []; } },
    ARTIFACTS: { async list() { calls.push("list"); return { objects: [], truncated: false }; }, async delete() { calls.push("delete"); } },
    async stopCapture() { calls.push("stop"); return true; },
  };
  return { env, calls };
}
test("authorized owner gets explicit default retention without touching recordings", async () => {
  const { env, calls } = fixture();
  env.JOBS.prepare = (sql: string) => {
    const q = { bind() { return q; }, async first<T>() { return (sql.includes("memberships") ? { role: "owner" } : null) as T | null; }, async all<T>() { return { results: [] as T[] }; }, async run() { return { meta: { changes: 0 } }; } };
    return q;
  };
  assert.deepEqual(await getRetentionPolicy(env, auth), { audioDays: 7, resultDays: 90 });
  assert.deepEqual(calls, []);
});

test("missing workspace membership cannot inspect retention or start deletion", async () => {
  const { env, calls } = fixture();
  await assert.rejects(getRetentionPolicy(env, auth));
  await assert.rejects(requestMeetingDeletion(env, auth, "meeting"));
  assert.deepEqual(calls, []);
});
test("unsafe meeting identity never reaches capture stop or storage cleanup", async () => {
  const { env, calls } = fixture();
  await assert.rejects(requestMeetingDeletion(env, auth, "../other"));
  assert.deepEqual(calls, []);
});
