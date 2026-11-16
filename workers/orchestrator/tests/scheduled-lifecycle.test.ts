import assert from "node:assert/strict";
import test from "node:test";
import { scheduledLifecycle } from "../src/scheduled-lifecycle.ts";
function fixture() {
  const values = new Map<string, unknown>(); let tail: Promise<unknown> = Promise.resolve();
  const context = {
    storage: { async get<T>(key: string) { return values.get(key) as T | undefined; }, async put(key: string, value: unknown) { values.set(key, value); } },
    blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T> { const pending = tail.then(callback); tail = pending.catch(() => {}); return pending; },
  };
  let destroys = 0; let forwards = 0;
  const container = { running: false, async destroy() { destroys++; container.running = false; } };
  const request = (path: string) => new Request(`http://capture:8080${path}`);
  const call = (path: string, forward = async () => { forwards++; container.running = true; return new Response(null, { status: 202 }); }) => scheduledLifecycle(request(path), context, container, forward);
  return { values, context, container, call, counts: () => ({ destroys, forwards }) };
}
test("cancelling a never-started scheduled DO confirms stop without boot and tombstones late start", async () => {
  const f = fixture();
  assert.equal((await f.call("/stop-scheduled")).status, 200);
  assert.equal((await f.call("/start-scheduled")).status, 409);
  assert.deepEqual(f.counts(), { destroys: 1, forwards: 0 });
  assert.equal(f.values.get("scheduled-cancelled"), true);
});
test("scheduled controls before start never invoke container readiness", async () => {
  for (const path of ["/status", "/screenshot", "/activate", "/operator-action", "/stop"]) {
    const f = fixture(); const result = await f.call(path);
    assert.equal(result.status, path === "/status" ? 200 : 409);
    assert.deepEqual(f.counts(), { destroys: 0, forwards: 0 });
  }
});
test("cancel preempts in-flight readiness and shutdown failure cannot claim confirmed stop", async () => {
  const f = fixture(); let resolve!: (response: Response) => void; let started!: () => void;
  const entered = new Promise<void>(resolve => { started = resolve; });
  const pending = f.call("/start-scheduled", () => { f.container.running = true; started(); return new Promise<Response>(r => { resolve = r; }); });
  await entered;
  assert.equal((await f.call("/stop-scheduled")).status, 200);
  assert.equal(f.container.running, false);
  assert.equal((await f.call("/start-scheduled")).status, 409);
  resolve(new Response(null, { status: 409 })); await pending;
  f.container.destroy = async () => { throw new Error("destroy unavailable"); };
  assert.equal((await f.call("/stop-scheduled")).status, 502);
  assert.equal(f.values.get("scheduled-cancelled"), true);
});
