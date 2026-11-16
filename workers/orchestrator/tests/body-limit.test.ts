import assert from "node:assert/strict";
import test from "node:test";
import { handleRequest } from "../src/gateway.ts";

const token = "body-limit-test-token";

test("oversized bodies are rejected before container lookup", async () => {
  let lookedUp = false;
  const response = await handleRequest(new Request("https://control.example/start", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
    body: "x".repeat(4097),
  }), {
    CAPTURE_AUTH_TOKEN: token,
    CAPTURE_CONTAINER: {
      getByName() {
        lookedUp = true;
        throw new Error("must not create a container");
      },
    },
  });
  assert.equal(response.status, 413);
  assert.equal(lookedUp, false);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
});

test("a streamed body exceeding the bound is cancelled", async () => {
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(4096));
      controller.enqueue(new Uint8Array(1));
    },
    cancel() { cancelled = true; },
  });
  const request = new Request("https://control.example/operator-action", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
    body,
    duplex: "half",
  } as RequestInit);
  const response = await handleRequest(request, {
    CAPTURE_AUTH_TOKEN: token,
    CAPTURE_CONTAINER: { getByName() { throw new Error("must not forward"); } },
  });
  assert.equal(response.status, 413);
  assert.equal(cancelled, true);
});
