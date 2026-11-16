import assert from "node:assert/strict";
import test from "node:test";
import { processMeeting } from "../src/pipeline.ts";
import type { PipelineDependencies, MeetingRecord, Transcript } from "../src/contracts.ts";

const job = { organizationId: "org", meetingId: "meeting", generation: 1 };
const prefix = "organizations/org/meetings/meeting/generations/1/";
const transcript: Transcript = { segments: [{ id: "s1", startMs: 0, endMs: 1000, text: "Review the draft.", speaker: null }] };
const summary = { overview: "Draft review.", decisions: [], actions: [{ text: "Review the draft.", evidence: ["s1"], owner: null, due: null }] };
function fixture() {
  const objects = new Map<string, unknown>([[`${prefix}transcript.json`, transcript], [`${prefix}summary.json`, summary]]);
  const record: MeetingRecord = { ...job, claimId: "claim", state: "pending", tombstoned: false, audioKey: `${prefix}audio`, transcriptKey: null };
  let ready = 0;
  const deps: PipelineDependencies & { recoverArtifacts: boolean } = {
    recoverArtifacts: true,
    repository: {
      async claim() { return { ...record }; }, async isCurrent() { return true; },
      async saveTranscript(_job, _claim, key) { record.transcriptKey = key; record.state = "transcribed"; return true; },
      async markReady() { ready++; record.state = "ready"; return true; }, async release() {},
    },
    storage: {
      async get(key) { const object = objects.get(key); if (!object) return null; const bytes = new TextEncoder().encode(JSON.stringify(object)); return { size: bytes.byteLength, contentType: "application/json", async arrayBuffer() { return Uint8Array.from(bytes).buffer; } }; },
      async put() { assert.fail("recovery must not overwrite an immutable artifact"); },
    },
    transcriber: { async transcribe() { assert.fail("persisted transcript must not be retranscribed"); } },
    summarizer: { async summarize() { assert.fail("persisted summary must not be regenerated"); } },
  };
  return { deps, record, objects, ready: () => ready };
}
test("recovers canonical orphan transcript and summary after failed publication without another provider charge", async () => {
  const f = fixture();
  assert.deepEqual(await processMeeting(job, f.deps), { status: "ready" });
  assert.equal(f.ready(), 1);
  assert.equal(f.record.transcriptKey, `${prefix}transcript.json`);
});
test("invalid orphan evidence fails closed instead of publishing or overwriting", async () => {
  const f = fixture();
  f.record.state = "transcribed"; f.record.transcriptKey = `${prefix}transcript.json`;
  f.objects.set(`${prefix}summary.json`, { ...summary, decisions: [{ text: "Invented", evidence: ["missing"] }] });
  await assert.rejects(processMeeting(job, f.deps));
  assert.equal(f.ready(), 0);
});
