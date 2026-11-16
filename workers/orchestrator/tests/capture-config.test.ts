import assert from "node:assert/strict";
import test from "node:test";
import { captureEnvironment } from "../src/capture-config.ts";

// Ephemeral test values never authenticate to a real service.
const token = crypto.randomUUID();
const providerKey = crypto.randomUUID();
const ingestionKey = crypto.randomUUID();

test("recording defaults to no provider credential", () => {
  const env = captureEnvironment({ CAPTURE_AUTH_TOKEN: token, DEEPGRAM_API_KEY: providerKey });
  assert.equal(env.CAPTURE_MODE, "recording");
  assert.equal(env.CAPTURE_AUTH_TOKEN, token);
  assert.equal(env.CAPTURE_BIND, "0.0.0.0:8080");
  assert.equal(Object.hasOwn(env, "DEEPGRAM_API_KEY"), false);
});

test("streaming is explicit and requires a provider key", () => {
  assert.throws(() => captureEnvironment({ CAPTURE_AUTH_TOKEN: token, CAPTURE_MODE: "streaming" }));
  assert.equal(captureEnvironment({ CAPTURE_AUTH_TOKEN: token, CAPTURE_MODE: "streaming", DEEPGRAM_API_KEY: providerKey }).DEEPGRAM_API_KEY, providerKey);
});

test("recording ingestion passes only a fixed HTTPS origin and paired separate credential", () => {
  const config = { CAPTURE_AUTH_TOKEN: token, INGEST_BASE_URL: "https://ingestion.example", INGEST_ADMIN_TOKEN: ingestionKey };
  const env = captureEnvironment(config);
  assert.equal(env.INGEST_BASE_URL, "https://ingestion.example");
  assert.equal(env.INGEST_ADMIN_TOKEN, ingestionKey);
  for (const base of ["http://ingestion.example", "https://user:password@ingestion.example", "https://ingestion.example/path", "https://ingestion.example?target=elsewhere", "https://ingestion.example:444"]) {
    assert.throws(() => captureEnvironment({ ...config, INGEST_BASE_URL: base }));
  }
  assert.throws(() => captureEnvironment({ CAPTURE_AUTH_TOKEN: token, INGEST_BASE_URL: config.INGEST_BASE_URL }));
  assert.throws(() => captureEnvironment({ CAPTURE_AUTH_TOKEN: token, INGEST_ADMIN_TOKEN: ingestionKey }));
  assert.throws(() => captureEnvironment({ ...config, CAPTURE_MODE: "streaming", DEEPGRAM_API_KEY: providerKey }));
});

test("invalid mode and weak control configuration fail closed", () => {
  for (const mode of ["", "Streaming", "unknown"]) {
    assert.throws(() => captureEnvironment({ CAPTURE_AUTH_TOKEN: token, CAPTURE_MODE: mode }));
  }
  for (const bad of [undefined, "", "short", "x".repeat(32) + " ", "x".repeat(32) + "\n"]) {
    assert.throws(() => captureEnvironment({ CAPTURE_AUTH_TOKEN: bad }));
  }
});
