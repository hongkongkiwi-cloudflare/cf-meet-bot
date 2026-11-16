import assert from "node:assert/strict";
import test, { after } from "node:test";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { callbackOAuth, decryptTokens } from "../src/auth.ts";
import type { AuthSession } from "../src/auth.ts";
import { HttpError, hash, randomToken } from "../src/runtime.ts";
import type { Database, Env, Statement } from "../src/runtime.ts";

// Native workerd rejects every fetch whose init carries redirect "error" (the deployed
// OAuth breakage), and redirect "follow" would silently chase provider redirects. These
// tests run the real callbackOAuth token exchange with its real fetch init executed by
// the installed workerd runtime (via miniflare from the wrangler dependency tree)
// against a loopback-only token endpoint, plus a source-level guard over every
// production redirect setting. The runtime is required, never skipped or mocked.

const PROVIDER_TOKEN_URL = "https://api.linear.app/oauth/token";

function fixture() {
  const sqlite = new DatabaseSync(":memory:");
  const migrations = new URL("../../pipeline/migrations/", import.meta.url);
  const names = readdirSync(migrations).filter(name => name.endsWith(".sql")).sort();
  for (const name of names) sqlite.exec(readFileSync(new URL(name, migrations), "utf8"));
  class Query implements Statement {
    values: unknown[] = [];
    readonly sql: string;
    constructor(sql: string) { this.sql = sql; }
    bind(...values: unknown[]) { this.values = values; return this; }
    first<T>() { return Promise.resolve((sqlite.prepare(this.sql).get(...this.values as never[]) ?? null) as T | null); }
    all<T>() { return Promise.resolve({ results: sqlite.prepare(this.sql).all(...this.values as never[]) as T[] }); }
    run() { return Promise.resolve({ meta: { changes: Number(sqlite.prepare(this.sql).run(...this.values as never[]).changes) } }); }
  }
  const db: Database = {
    prepare: sql => new Query(sql),
    async batch(queries) { const results = []; for (const query of queries) results.push(await query.run()); return results; },
  };
  sqlite.exec(`INSERT INTO users VALUES ('u','google-sub','person@example.com',1); INSERT INTO organizations VALUES ('org','Personal','u'); INSERT INTO memberships VALUES ('org','u','owner');`);
  const env: Env = { JOBS: db, ARTIFACTS: { async get() { return null; } }, APP_ORIGIN: "https://app.example.com", GOOGLE_CLIENT_ID: "google-client", GOOGLE_CLIENT_SECRET: "google-secret", LINEAR_CLIENT_ID: "linear-client", LINEAR_CLIENT_SECRET: "linear-secret", TOKEN_ENCRYPTION_KEY: btoa("k".repeat(32)) };
  return { sqlite, env };
}

interface Captured { url: string; method: string; contentType: string; body: string }
interface TokenEndpoint { base: string; hits: Captured[]; close(): Promise<void> }

function tokenEndpoint(behavior: "ok" | "hop" | "reject"): Promise<TokenEndpoint> {
  const hits: Captured[] = [];
  const server = http.createServer((request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => { body += chunk; });
    request.on("end", () => {
      const rawType = request.headers["content-type"];
      hits.push({ url: request.url ?? "/", method: request.method ?? "", contentType: Array.isArray(rawType) ? rawType[0] ?? "" : rawType ?? "", body });
      if (request.url === "/ok") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ access_token: "loopback-access-token", refresh_token: "loopback-refresh-token", expires_in: 3600, scope: "read issues:create" }));
      } else if (behavior === "hop") {
        response.writeHead(302, { location: "/ok" });
        response.end();
      } else if (behavior === "reject") {
        response.writeHead(400, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: "invalid_grant" }));
      } else {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ access_token: "loopback-access-token", refresh_token: "loopback-refresh-token", expires_in: 3600, scope: "read issues:create" }));
      }
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({ base: `http://127.0.0.1:${port}`, hits, close: () => new Promise(resolveClose => server.close(() => resolveClose())) });
    });
  });
}

// Executes fetches with workerd's native fetch; a raw non-2xx status cannot cross the
// miniflare transport, so outcomes return as an envelope and are rebuilt into a Response
// with workerd's observed status. Fetch errors (including workerd's redirect "error"
// TypeError) propagate as rejections, exactly as tokenRequest will see them.
const forwarderScript = `
export default {
  async fetch(request) {
    const { target, init } = await request.json();
    const response = await fetch(target, {
      method: init.method,
      redirect: init.redirect,
      headers: init.headers,
      body: init.body == null ? undefined : new URLSearchParams(init.body),
      signal: AbortSignal.timeout(20_000),
    });
    const body = await response.text();
    return Response.json({ status: response.status, ok: response.ok, body });
  },
};
`;

interface ForwardWorker { fetch(input: string, init?: unknown): Promise<Response> }
let runtime: Promise<{ worker: ForwardWorker; dispose(): Promise<void> }> | null = null;

function resolveMiniflareEntry(): string {
  const require = createRequire(import.meta.url);
  const modulesRoot = new URL("../node_modules/", import.meta.url);
  const failures: string[] = [];
  try {
    return require.resolve("miniflare", { paths: [new URL("wrangler/", modulesRoot).pathname] });
  } catch (error) { failures.push(`resolution via wrangler failed: ${String(error)}`); }
  try {
    const store = new URL(".pnpm/", modulesRoot);
    for (const name of readdirSync(store).filter(entry => entry.startsWith("miniflare@")).sort()) {
      const candidate = new URL(`.pnpm/${name}/node_modules/miniflare/dist/src/index.js`, modulesRoot);
      if (existsSync(candidate)) return fileURLToPath(candidate);
    }
    failures.push("no miniflare copy found in the pnpm virtual store");
  } catch (error) { failures.push(`virtual store scan failed: ${String(error)}`); }
  assert.fail(`Real workerd runtime unavailable (${failures.join("; ")}); refusing to assert redirect behavior without the production runtime`);
}

async function workerdRuntime() {
  if (!runtime) {
    runtime = (async () => {
      const { Miniflare } = await import(resolveMiniflareEntry()) as { Miniflare: new (options: unknown) => { getWorker(): Promise<ForwardWorker>; dispose(): Promise<void> } };
      const miniflare = new Miniflare({
        workers: [{
          config: {
            name: "redirect-forwarder",
            compatibilityDate: "2026-11-01",
            manifest: { mainModule: "worker.mjs", modulesRoot: "/virtual", modules: { "worker.mjs": { type: "esm", contents: forwarderScript } } },
          },
        }],
      });
      try { return { worker: await miniflare.getWorker(), dispose: () => miniflare.dispose() }; }
      catch (error) { await miniflare.dispose(); throw error; }
    })();
  }
  return runtime;
}

async function withWorkerdTokenExchange<T>(endpoint: TokenEndpoint, run: () => Promise<T>): Promise<T> {
  const { worker } = await workerdRuntime();
  const original = globalThis.fetch;
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url !== PROVIDER_TOKEN_URL) return Promise.reject(new Error(`Unexpected outbound fetch during token exchange: ${url}`));
    return worker.fetch("https://workerd-forward.test/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ target: `${endpoint.base}/token`, init: { method: init?.method, redirect: init?.redirect, headers: init?.headers, body: init?.body == null ? null : String(init.body) } }),
    }).then(async forwarded => {
      const envelope = JSON.parse(await forwarded.text()) as { status: number; body: string | null };
      return new Response(envelope.body, { status: envelope.status, headers: { "content-type": "application/json" } });
    });
  }) as typeof fetch;
  try { return await run(); } finally { globalThis.fetch = original; }
}

async function driveLinearCallback(env: Env): Promise<Response> {
  const state = randomToken();
  await env.JOBS.prepare("INSERT INTO oauth_states VALUES (?, 'linear', 'linear', ?, 'org', 'verifier', 'nonce', ?)")
    .bind(await hash(state), "session-hash", Date.now() + 60_000).run();
  const auth: AuthSession = { tokenHash: "session-hash", userId: "u", organizationId: "org", role: "owner", email: "person@example.com", organizationName: "Personal", csrfToken: "csrf" };
  const request = new Request(`https://app.example.com/auth/linear/callback?state=${state}&code=loopback-code`, { headers: { cookie: `__Host-oauth=${state}` } });
  return callbackOAuth(request, env, auth, "linear");
}

after(async () => { await runtime?.then(active => active.dispose(), () => {}); });

test("real workerd completes the OAuth token exchange when the provider answers 2xx", async () => {
  const { env } = fixture();
  const endpoint = await tokenEndpoint("ok");
  try {
    const response = await withWorkerdTokenExchange(endpoint, () => driveLinearCallback(env));
    assert.equal(response.status, 302);
    assert.equal(response.headers.get("location"), "https://app.example.com");
    assert.equal(endpoint.hits.length, 1);
    assert.equal(endpoint.hits[0].url, "/token");
    assert.equal(endpoint.hits[0].method, "POST");
    assert.match(endpoint.hits[0].contentType, /application\/x-www-form-urlencoded/);
    const sent = new URLSearchParams(endpoint.hits[0].body);
    assert.equal(sent.get("grant_type"), "authorization_code");
    assert.equal(sent.get("code"), "loopback-code");
    assert.equal(sent.get("code_verifier"), "verifier");
    const row = await env.JOBS.prepare("SELECT encrypted_tokens FROM oauth_connections WHERE organization_id = 'org' AND provider = 'linear'").first<{ encrypted_tokens: string }>();
    assert.ok(row, "token exchange must persist the connection");
    assert.equal((await decryptTokens(env, "org", "linear", row.encrypted_tokens)).access_token, "loopback-access-token");
  } finally { await endpoint.close(); }
});

test("real workerd refuses followed provider redirects during the OAuth token exchange", async () => {
  const { env } = fixture();
  const endpoint = await tokenEndpoint("hop");
  try {
    await assert.rejects(withWorkerdTokenExchange(endpoint, () => driveLinearCallback(env)), error => {
      assert.ok(error instanceof HttpError, `expected HttpError, got ${error?.constructor?.name}: ${String(error)}`);
      return true;
    });
    assert.equal(endpoint.hits.length, 1);
    assert.equal(endpoint.hits[0].url, "/token");
    assert.ok(!endpoint.hits.some(hit => hit.url === "/ok"), "the redirect target must never be requested");
  } finally { await endpoint.close(); }
});

test("real workerd surfaces non-2xx provider responses as OAuth exchange rejections", async () => {
  const { env } = fixture();
  const endpoint = await tokenEndpoint("reject");
  try {
    await assert.rejects(withWorkerdTokenExchange(endpoint, () => driveLinearCallback(env)), error => {
      assert.ok(error instanceof HttpError, `expected HttpError, got ${error?.constructor?.name}: ${String(error)}`);
      assert.equal(error.status, 502);
      assert.equal(error.message, "OAuth exchange rejected. Reconnect the account.");
      return true;
    });
    assert.equal(endpoint.hits.length, 1);
  } finally { await endpoint.close(); }
});

test("every production outbound fetch uses manual redirect handling", () => {
  const src = new URL("../src/", import.meta.url);
  const offenders: string[] = [];
  let manual = 0;
  for (const name of readdirSync(src).filter(entry => entry.endsWith(".ts")).sort()) {
    for (const match of readFileSync(new URL(name, src), "utf8").matchAll(/redirect:\s*"(manual|error|follow)"/g)) {
      if (match[1] === "manual") manual += 1;
      else offenders.push(`${name}: ${match[0]}`);
    }
  }
  assert.deepEqual(offenders, [], 'native workerd throws on redirect "error" and redirect "follow" chases redirects; production must use "manual" and reject non-2xx responses');
  assert.ok(manual >= 1, "expected explicit manual redirect settings in production fetch sites");
});
