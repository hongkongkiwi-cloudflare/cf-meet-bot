import assert from "node:assert/strict";
import test from "node:test";
import type { TestContext } from "node:test";
import { handleScheduledRequest } from "../src/scheduling.ts";

const TOKEN = "scheduler-token-that-has-at-least-32-bytes";
const RUN_ID = "123e4567-e89b-42d3-a456-426614174000";
const MEET_URL = "https://meet.google.com/abc-defg-hij";
const identity = { runId: RUN_ID, meetUrl: MEET_URL };

function fixture(t: TestContext) {
  const provider = t.mock.method(globalThis, "fetch", (async () => { assert.fail("Scheduled mode forwarding must not contact providers"); }) as typeof fetch);
  t.after(() => assert.equal(provider.mock.callCount(), 0));
  const lookups: string[] = [];
  const calls: Request[] = [];
  const env = {
    SCHEDULER_TOKEN: TOKEN, CAPTURE_AUTH_TOKEN: "native-capture-token",
    CAPTURE_CONTAINER: { getByName(name: string) { lookups.push(name); return { async fetch(request: Request) { calls.push(request); return Response.json({ phase: "awaiting_activation" }, { status: 202 }); } }; } },
  };
  const start = (body: unknown, secret = TOKEN) => handleScheduledRequest(new Request("https://runner/internal/schedules/start", { method: "POST", headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" }, body: JSON.stringify(body) }), env);
  return { lookups, calls, start };
}

test("scheduled capture maps explicit mode booleans into native config without activating recording", async t => {
  for (const config of [{ notesEnabled: false, liveEnabled: true }, { notesEnabled: true, liveEnabled: false }, { notesEnabled: true, liveEnabled: true }]) {
    await t.test(`notes=${config.notesEnabled}, live=${config.liveEnabled}`, async t => {
      const f = fixture(t);
      const response = await f.start({ ...identity, config });
      assert.equal(response.status, 202);
      assert.equal(response.headers.get("Cache-Control"), "no-store");
      assert.deepEqual(f.lookups, [`scheduled-${RUN_ID}`]);
      assert.equal(f.calls.length, 1);
      assert.equal(new URL(f.calls[0].url).pathname, "/start-scheduled");
      assert.equal(f.calls[0].method, "POST");
      assert.equal(f.calls[0].headers.get("Authorization"), "Bearer native-capture-token");
      assert.equal(f.calls[0].headers.get("X-Capture-Scheduled"), "1");
      assert.deepEqual(await f.calls[0].json(), { run_id: RUN_ID, meet_url: MEET_URL, consent_acknowledged: true, config: { notes_enabled: config.notesEnabled, live_enabled: config.liveEnabled } });
    });
  }
});

test("omitted scheduled config preserves the exact legacy native start payload", async t => {
  const f = fixture(t);
  assert.equal((await f.start(identity)).status, 202);
  assert.deepEqual(f.lookups, [`scheduled-${RUN_ID}`]);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(await f.calls[0].json(), { run_id: RUN_ID, meet_url: MEET_URL, consent_acknowledged: true });
});

test("scheduled config rejects malformed, extra, and both-disabled fields before container lookup and after authentication", async t => {
  const f = fixture(t);
  const invalid = [
    null, [], true, {},
    { notesEnabled: true }, { liveEnabled: true },
    { notesEnabled: "false", liveEnabled: true }, { notesEnabled: 0, liveEnabled: true }, { notesEnabled: null, liveEnabled: true },
    { notesEnabled: true, liveEnabled: "true" }, { notesEnabled: true, liveEnabled: 1 }, { notesEnabled: true, liveEnabled: null },
    { notesEnabled: false, liveEnabled: false },
    { notesEnabled: true, liveEnabled: false, activate: true },
    { notes_enabled: true, live_enabled: false },
  ];
  for (const config of invalid) {
    const body = { ...identity, config };
    assert.equal((await f.start(body, "native-capture-token")).status, 401, "native credentials cannot authorize scheduler modes");
    assert.equal((await f.start(body)).status, 400, JSON.stringify(config));
    assert.deepEqual(f.lookups, []);
    assert.equal(f.calls.length, 0);
  }
  assert.equal((await f.start({ ...identity, config: { notesEnabled: true, liveEnabled: false }, activate: true })).status, 400);
  assert.deepEqual(f.lookups, []);
  assert.equal(f.calls.length, 0);
});
