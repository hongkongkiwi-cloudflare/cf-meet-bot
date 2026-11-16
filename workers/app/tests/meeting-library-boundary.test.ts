import assert from "node:assert/strict";
import test from "node:test";
import { listMeetingPage, exportMeetingNotes } from "../src/meeting-library.ts";
import type { Env } from "../src/runtime.ts";

const auth = { userId: "user", organizationId: "org", role: "member" as const };
function emptyEnv(): Env {
  return { JOBS: { prepare() { const query = { bind() { return query; }, async first() { return { role: "member" }; }, async all() { return { results: [] }; }, async run() { return { meta: { changes: 0 } }; } }; return query; }, async batch() { return []; } }, ARTIFACTS: { async get() { return null; } } } as unknown as Env;
}
test("authorized empty library returns an empty page rather than fabricated meetings", async () => {
  assert.deepEqual(await listMeetingPage(emptyEnv(), auth), { meetings: [], nextCursor: null });
});
test("invalid limits and cursors reject before accessing storage", async () => {
  const env = emptyEnv();
  for (const limit of [0, -1, 101, 1.5]) await assert.rejects(listMeetingPage(env, auth, { limit }));
  await assert.rejects(listMeetingPage(env, auth, { cursor: "not a cursor" }));
});
test("notes downloads reject unsafe meeting IDs and unsupported formats", async () => {
  await assert.rejects(exportMeetingNotes(emptyEnv(), auth, "../other", "json"));
  await assert.rejects(exportMeetingNotes(emptyEnv(), auth, "meeting", "html" as "json"));
});
