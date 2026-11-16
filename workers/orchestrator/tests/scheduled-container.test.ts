import assert from "node:assert/strict";
import test from "node:test";
import { registerHooks } from "node:module";
const hooks = registerHooks({ resolve(specifier, context, next) {
  if (specifier === "cloudflare:workers") return { url: "data:text/javascript,export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }", shortCircuit: true };
  return next(specifier, context);
} });
const { CaptureContainer } = await import("../src/index.ts"); hooks.deregister();
function fixture() {
  const values = new Map<string, unknown>(); let tail: Promise<unknown> = Promise.resolve();
  let boots = 0, destroys = 0, nativeStarts = 0;
  let health: Promise<Response> = Promise.resolve(new Response("ok"));
  const container = {
    running: false, images: { base: "test" },
    start() { boots++; container.running = true; },
    async destroy() { destroys++; container.running = false; },
    async setInactivityTimeout() {},
    getTcpPort() { return { fetch(request: Request) { if (new URL(request.url).pathname === "/health") return health; nativeStarts++; return Promise.resolve(new Response(null, { status: 202 })); } }; },
  };
  const ctx = { container, storage: { async get(key: string) { return values.get(key); }, async put(key: string, value: unknown) { values.set(key, value); } },
    blockConcurrencyWhile<T>(callback: () => Promise<T>) { const result = tail.then(callback); tail = result.catch(() => {}); return result; } };
  const instance = new CaptureContainer(ctx as never, { CAPTURE_AUTH_TOKEN: "capture-control-token-at-least-32-bytes" } as never);
  const call = (path: string) => instance.fetch(new Request(`http://capture:8080${path}`, { method: "POST", headers: { "X-Capture-Scheduled": "1" } }));
  return { call, values, container, setHealth(value: Promise<Response>) { health = value; }, counts: () => ({ boots, destroys, nativeStarts }) };
}
test("real scheduled DO never boots for pre-start controls or late start after cancellation", async () => {
  const f = fixture();
  assert.equal((await f.call("/activate")).status, 409);
  assert.equal((await f.call("/status")).status, 200);
  assert.equal((await f.call("/stop-scheduled")).status, 200);
  assert.equal((await f.call("/start-scheduled")).status, 409);
  assert.deepEqual(f.counts(), { boots: 0, destroys: 1, nativeStarts: 0 });
});
test("real scheduled DO cancellation destroys in-flight startup and prevents late native forwarding", async () => {
  const f = fixture(); let ready!: (response: Response) => void;
  f.setHealth(new Promise<Response>(resolve => { ready = resolve; }));
  const start = f.call("/start-scheduled");
  for (let turn = 0; turn < 20 && f.counts().boots === 0; turn++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.counts().boots, 1);
  assert.equal((await f.call("/stop-scheduled")).status, 200);
  ready(new Response("ok"));
  assert.equal((await start).status, 409);
  assert.deepEqual(f.counts(), { boots: 1, destroys: 1, nativeStarts: 0 });
});
