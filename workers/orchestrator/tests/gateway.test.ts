import assert from "node:assert/strict";
import test from "node:test";
import { handleRequest } from "../src/gateway.ts";
import type { CaptureEnvironment } from "../src/gateway.ts";

const TOKEN = "gateway-test-token";
const AUTHORIZATION = `Bearer ${TOKEN}`;
const ROUTES = [
  ["GET", "/status"],
  ["GET", "/screenshot"],
  ["POST", "/start"],
  ["POST", "/activate"],
  ["POST", "/stop"],
  ["POST", "/operator-action"],
] as const;

function request(path: string, method = "GET", authorization: string | null = AUTHORIZATION) {
  const headers = new Headers();
  if (authorization !== null) headers.set("Authorization", authorization);
  return new Request(`https://orchestrator.example${path}`, { method, headers });
}

function fixture(token: string | undefined = TOKEN) {
  const names: string[] = [];
  const forwarded: Request[] = [];
  const env: CaptureEnvironment = {
    CAPTURE_AUTH_TOKEN: token,
    CAPTURE_CONTAINER: {
      getByName(name) {
        names.push(name);
        return {
          async fetch(incoming) {
            forwarded.push(incoming);
            return new Response("capture response", {
              status: 202,
              headers: { "Content-Type": "text/plain" },
            });
          },
        };
      },
    },
  };
  return { env, names, forwarded };
}

test("GET /health is public and does not inspect a container", async () => {
  const { env, names, forwarded } = fixture();
  env.CAPTURE_AUTH_TOKEN = undefined;
  const response = await handleRequest(request("/health", "GET", null), env);
  assert.equal(response.status, 200);
  const body = await response.text();
  assert.ok(body.length > 0);
  assert.doesNotMatch(body, /gateway-test-token|feasibility|capture:8080/);
  assert.deepEqual(names, []);
  assert.deepEqual(forwarded, []);
});

test("POST /health is not a supported public operation", async () => {
  const { env, names } = fixture();
  const response = await handleRequest(request("/health", "POST", null), env);
  assert.equal(response.status, 405);
  assert.deepEqual(names, []);
});

test("missing or empty authentication configuration fails closed before container lookup", async () => {
  for (const token of [undefined, ""]) {
    for (const [method, path] of [...ROUTES, ["GET", "/unknown"]] as const) {
      const { env, names, forwarded } = fixture();
      env.CAPTURE_AUTH_TOKEN = token;
      const response = await handleRequest(request(path, method), env);
      assert.equal(response.status, 503, `${method} ${path}, configured token ${String(token)}`);
      assert.deepEqual(names, []);
      assert.deepEqual(forwarded, []);
    }
  }
});

test("every nonhealth route requires exact Bearer authentication before container lookup", async () => {
  for (const authorization of [
    null,
    "",
    "Bearer ",
    "Bearer incorrect-token",
    TOKEN,
    `Basic ${TOKEN}`,
    `bearer ${TOKEN}`,
    `Bearer  ${TOKEN}`,
    `Bearer ${TOKEN}-extra`,
  ]) {
    for (const [method, path] of [...ROUTES, ["GET", "/unknown"]] as const) {
      const { env, names, forwarded } = fixture();
      const response = await handleRequest(request(path, method, authorization), env);
      assert.equal(response.status, 401, `${method} ${path}, authorization ${String(authorization)}`);
      assert.deepEqual(names, []);
      assert.deepEqual(forwarded, []);
    }
  }
});

test("only the supported methods and paths reach the fixed feasibility container", async () => {
  for (const [method, path] of ROUTES) {
    const { env, names, forwarded } = fixture();
    const body = method === "POST" ? JSON.stringify({ fixture: path }) : undefined;
    const incoming = new Request(`https://orchestrator.example${path}`, {
      method,
      headers: {
        Authorization: AUTHORIZATION,
        "Content-Type": "application/json",
        Cookie: "session=do-not-forward",
        "X-Forwarded-Host": "attacker.example",
        "X-Container-Name": "attacker-container",
        "X-Arbitrary-Header": "do-not-forward",
      },
      body,
    });
    const response = await handleRequest(incoming, env);
    assert.deepEqual(names, ["feasibility"], `${method} ${path}`);
    assert.equal(forwarded.length, 1);
    const backend = forwarded[0];
    assert.equal(backend.url, `http://capture:8080${path}`);
    assert.equal(backend.method, method);
    assert.deepEqual(Object.fromEntries(backend.headers), {
      authorization: AUTHORIZATION,
      "content-type": "application/json",
    });
    assert.equal(await backend.text(), body ?? "");
    assert.equal(response.status, 202);
    assert.equal(response.headers.get("Content-Type"), "text/plain");
    assert.equal(await response.text(), "capture response");
  }
});

test("unknown routes and unsupported methods are not forwarded", async () => {
  for (const [method, path, status] of [
    ["GET", "/unknown", 404],
    ["POST", "/https://attacker.example/start", 404],
    ["POST", "/start/extra", 404],
    ["GET", "/status/", 404],
    ["POST", "/status", 405],
    ["POST", "/screenshot", 405],
    ["GET", "/start", 405],
    ["GET", "/activate", 405],
    ["GET", "/stop", 405],
    ["GET", "/operator-action", 405],
    ["DELETE", "/start", 405],
  ] as const) {
    const { env, names, forwarded } = fixture();
    const response = await handleRequest(request(path, method), env);
    assert.equal(response.status, status, `${method} ${path}`);
    assert.deepEqual(names, []);
    assert.deepEqual(forwarded, []);
  }
});

test("caller queries cannot choose a destination or alter a supported operation", async () => {
  for (const [method, path] of [
    ["GET", "/status?container=attacker-container"],
    ["GET", "/screenshot?url=https%3A%2F%2Fattacker.example"],
    ["POST", "/start?url=http%3A%2F%2Fattacker.example"],
  ] as const) {
    const { env, names, forwarded } = fixture();
    const response = await handleRequest(request(path, method), env);
    assert.equal(response.status, 400, `${method} ${path}`);
    assert.deepEqual(names, []);
    assert.deepEqual(forwarded, []);
  }
});

test("container lookup and fetch failures return a generic 502 without error details", async () => {
  const detail = "private-backend-error-fixture";
  for (const failure of ["lookup", "fetch"] as const) {
    const env: CaptureEnvironment = {
      CAPTURE_AUTH_TOKEN: TOKEN,
      CAPTURE_CONTAINER: {
        getByName(name) {
          assert.equal(name, "feasibility");
          if (failure === "lookup") throw new Error(`${detail} ${TOKEN}`);
          return {
            async fetch() {
              throw new Error(`${detail} ${TOKEN}`);
            },
          };
        },
      },
    };
    const response = await handleRequest(request("/status"), env);
    assert.equal(response.status, 502, failure);
    const outward = `${await response.text()} ${JSON.stringify(Object.fromEntries(response.headers))}`;
    assert.ok(!outward.includes(detail));
    assert.ok(!outward.includes(TOKEN));
    assert.doesNotMatch(outward, /Error:|\bat getByName\b|\bat Object\.fetch\b/);
  }
});
