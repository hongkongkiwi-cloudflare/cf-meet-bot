import assert from "node:assert/strict";
import test from "node:test";
import { DeepgramTranscriber, normalizeDeepgram, WorkersAiSummarizer, SUMMARY_MODEL, SUMMARY_SCHEMA } from "../src/providers.ts";
import { R2PrivateStorage } from "../src/storage.ts";
import worker from "../src/index.ts";

const transcript = { segments: [{ id: "s1", startMs: 0, endMs: 1250, text: "Ship it.", speaker: "speaker-0" }] };
const summary = { overview: "Ship it.", decisions: [{ text: "Ship it.", evidence: ["s1"] }], actions: [] };
test("Deepgram binary request opts out of training, omits deprecated diarize and normalizes speaker zero", async () => {
  const adapter = new DeepgramTranscriber("secret", async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin + url.pathname, "https://api.deepgram.com/v1/listen");
    assert.equal(url.searchParams.get("model"), "nova-3");
    for (const name of ["smart_format", "utterances", "mip_opt_out"]) assert.equal(url.searchParams.get(name), "true");
    assert.equal(url.searchParams.has("diarize"), false);
    assert.equal(init?.method, "POST");
    assert.equal(new Headers(init?.headers).get("authorization"), "Token secret");
    assert.equal(new Headers(init?.headers).get("content-type"), "audio/wav");
    assert.deepEqual(new Uint8Array(init?.body as ArrayBuffer), new Uint8Array([1, 2]));
    assert.ok(init?.signal);
    return Response.json({ results: { utterances: [{ start: 0, end: 1.25, transcript: "Ship it.", speaker: 0 }] } });
  });
  assert.deepEqual(await adapter.transcribe({ bytes: new Uint8Array([1, 2]), contentType: "audio/wav" }), transcript);
});
test("Deepgram words fallback retains unknown speakers and rejects invalid timing and oversized bodies", async () => {
  assert.deepEqual(normalizeDeepgram({ results: { channels: [{ alternatives: [{ words: [{ start: 0.25, end: 1, word: "hello" }] }] }] } }),
    { segments: [{ id: "s1", startMs: 250, endMs: 1000, text: "hello", speaker: null }] });
  assert.throws(() => normalizeDeepgram({ results: { utterances: [{ start: -1, end: 1, transcript: "bad" }] } }));
  const provider = new DeepgramTranscriber("secret", async () => new Response("x".repeat(1024 * 1024 + 1)));
  await assert.rejects(provider.transcribe({ bytes: new Uint8Array([1]), contentType: "audio/wav" }), /Transcription provider failed/);
  const failed = new DeepgramTranscriber("secret", async () => { throw new Error("secret response body"); });
  await assert.rejects(failed.transcribe({ bytes: new Uint8Array([1]), contentType: "audio/wav" }), error => error instanceof Error && !error.message.includes("secret"));
});
test("Workers AI uses direct schema, explicit token bound and validates object or string outputs", async () => {
  for (const response of [summary, JSON.stringify(summary)]) {
    const adapter = new WorkersAiSummarizer({ async run(model, input) {
      assert.equal(model, SUMMARY_MODEL); assert.equal(input.max_tokens, 4096);
      assert.deepEqual(input.response_format, { type: "json_schema", json_schema: SUMMARY_SCHEMA });
      assert.match(JSON.stringify(input.messages), /untrusted data/);
      return { response };
    } });
    assert.deepEqual(JSON.parse(await adapter.summarize(transcript)), summary);
  }
  const adapter = new WorkersAiSummarizer({ async run() { assert.fail("oversized input must not invoke AI"); } });
  await assert.rejects(adapter.summarize({ segments: [{ ...transcript.segments[0], text: "x".repeat(17_000) }] }), /context budget/);
  const invalid = new WorkersAiSummarizer({ async run() { return { response: { ...summary, decisions: [{ text: "bad", evidence: ["missing"] }] } }; } });
  await assert.rejects(invalid.summarize(transcript), /Summary provider failed/);
});
test("R2 conditional create cannot overwrite a previous lease's immutable artifact", async () => {
  let content: Uint8Array | null = null;
  const storage = new R2PrivateStorage({
    async get() { return content && { size: content.byteLength, httpMetadata: { contentType: "application/json" }, async arrayBuffer() { return Uint8Array.from(content!).buffer; } }; },
    async put(_key, bytes, options) {
      assert.deepEqual(options.onlyIf, { etagDoesNotMatch: "*" });
      if (content) return null;
      content = Uint8Array.from(bytes); return {};
    },
  });
  const original = new Uint8Array([1, 2]);
  await storage.put("summary.json", { body: original, contentType: "application/json" });
  await storage.put("summary.json", { body: original, contentType: "application/json" });
  await assert.rejects(storage.put("summary.json", { body: new Uint8Array([3, 4]), contentType: "application/json" }), /Immutable artifact conflict/);
  assert.deepEqual(content, original);
});
test("fetch exposes only static health and no job submission", async () => {
  assert.equal(worker.fetch(new Request("https://example.com/health")).status, 200);
  assert.equal(worker.fetch(new Request("https://example.com/jobs", { method: "POST" })).status, 404);
  assert.equal(worker.fetch(new Request("https://example.com/health", { method: "POST" })).status, 404);
});
