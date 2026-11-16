import assert from "node:assert/strict";
import test from "node:test";
import { WorkersAiSummarizer, MAX_SUMMARY_INPUT_BYTES } from "../src/providers.ts";
import { DEFAULT_SETTINGS, validateSummarySettings } from "../../app/src/security.ts";

test("maximum legal ASCII prompt leaves a dynamically bounded transcript budget", async () => {
  const settings = { ...DEFAULT_SETTINGS, prompt: "p".repeat(8000) };
  const segments = Array.from({ length: 100 }, (_, i) => ({ id: `s${i}`, startMs: i * 1000, endMs: i * 1000 + 900, text: "Discuss the draft. ".repeat(20), speaker: null }));
  let calls = 0;
  const summarizer = new WorkersAiSummarizer({ async run(_model, input) {
    calls++;
    assert.ok(new TextEncoder().encode(JSON.stringify(input.messages)).byteLength <= MAX_SUMMARY_INPUT_BYTES);
    return { response: { overview: "Section overview.", decisions: [], actions: [] } };
  } }, settings);
  const summary = JSON.parse(await summarizer.summarize({ segments }));
  assert.ok(calls > 1);
  assert.match(summary.overview, /Section overview/);
});
test("encoded multilingual preference overflow is rejected when saving settings", () => {
  assert.throws(() => validateSummarySettings({ ...DEFAULT_SETTINGS, prompt: "會".repeat(8000) }));
  assert.doesNotThrow(() => validateSummarySettings({ ...DEFAULT_SETTINGS, prompt: "會".repeat(3000) }));
});
