import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_MAX_AUDIO_BYTES, processMeeting } from "../src/contracts.ts";
import type { MeetingJob, MeetingRecord, PipelineDependencies, StoredObject, Summary, Transcript } from "../src/contracts.ts";

const job: MeetingJob = { organizationId: "org-a", meetingId: "meeting-1", generation: 2 };
const transcript: Transcript = {
  segments: [
    { id: "s1", startMs: 0, endMs: 1500, text: "We decided to ship the draft.", speaker: "speaker-0" },
    { id: "s2", startMs: 1600, endMs: 3000, text: "Someone needs to review it; no deadline yet.", speaker: null },
  ],
};
const summary: Summary = {
  overview: "The draft will ship after review.",
  decisions: [{ text: "Ship the draft.", evidence: ["s1"] }],
  actions: [{ text: "Review the draft.", evidence: ["s2"], owner: null, due: null }],
};
const encoder = new TextEncoder();
const decoder = new TextDecoder();
function key(identity: MeetingJob, artifact: string) {
  return `organizations/${identity.organizationId}/meetings/${identity.meetingId}/generations/${identity.generation}/${artifact}`;
}
function stored(bytes: Uint8Array, contentType = "audio/wav", size = bytes.byteLength): StoredObject {
  return { size, contentType, async arrayBuffer() { return Uint8Array.from(bytes).buffer; } };
}
function fixture(identity: MeetingJob = job) {
  const record: MeetingRecord = {
    ...identity, claimId: "claim-1", state: "pending", tombstoned: false,
    audioKey: key(identity, "audio"), transcriptKey: null,
  };
  const objects = new Map<string, StoredObject>([[record.audioKey, stored(new Uint8Array([1, 2, 3, 4]))]]);
  const writes = new Map<string, { body: Uint8Array; contentType: string }>();
  const calls = { claim: 0, reads: [] as string[], transcribe: 0, summarize: 0, save: 0, ready: 0, release: 0 };
  const state = { current: true, published: null as { transcriptKey: string; summaryKey: string } | null };
  const deps: PipelineDependencies = {
    repository: {
      async claim(actual) { assert.deepEqual(actual, identity); calls.claim++; return structuredClone(record); },
      async isCurrent(actual, claimId) {
        assert.deepEqual(actual, identity); assert.equal(claimId, record.claimId); return state.current;
      },
      async saveTranscript(actual, claimId, transcriptKey) {
        assert.deepEqual(actual, identity); assert.equal(claimId, record.claimId); calls.save++;
        if (!state.current) return false;
        record.state = "transcribed"; record.transcriptKey = transcriptKey; return true;
      },
      async markReady(actual, claimId, output) {
        assert.deepEqual(actual, identity); assert.equal(claimId, record.claimId); calls.ready++;
        if (!state.current) return false;
        record.state = "ready"; state.published = structuredClone(output); return true;
      },
      async release(actual, claimId) {
        assert.deepEqual(actual, identity); assert.equal(claimId, record.claimId); calls.release++;
      },
    },
    storage: {
      async get(objectKey) { calls.reads.push(objectKey); return objects.get(objectKey) ?? null; },
      async put(objectKey, object) {
        writes.set(objectKey, { body: Uint8Array.from(object.body), contentType: object.contentType });
        objects.set(objectKey, stored(object.body, object.contentType));
      },
    },
    transcriber: {
      async transcribe(audio) {
        calls.transcribe++; assert.deepEqual(audio.bytes, new Uint8Array([1, 2, 3, 4]));
        assert.equal(audio.contentType, "audio/wav"); return structuredClone(transcript);
      },
    },
    summarizer: {
      async summarize(actual) {
        calls.summarize++; assert.deepEqual(actual, transcript);
        assert.equal(record.transcriptKey, key(identity, "transcript.json"));
        assert.ok(objects.has(record.transcriptKey));
        return JSON.stringify(summary);
      },
    },
  };
  return { deps, record, objects, writes, calls, state };
}
function assertUnpublished(f: ReturnType<typeof fixture>) {
  assert.equal(f.state.published, null);
  assert.notEqual(f.record.state, "ready");
}

// Provider adapters are tested separately; these fakes exercise the public orchestration contract.
test("persists normalized transcript and evidence-linked summary under each tenant's generation", async () => {
  const allKeys: string[][] = [];
  for (const organizationId of ["org-a", "org-b"]) {
    const identity = { ...job, organizationId };
    const f = fixture(identity);
    assert.deepEqual(await processMeeting(identity, f.deps), { status: "ready" });
    assert.deepEqual(f.calls.reads, [key(identity, "audio")]);
    assert.equal(f.calls.transcribe, 1); assert.equal(f.calls.summarize, 1);
    assert.equal(f.calls.save, 1); assert.equal(f.calls.ready, 1); assert.equal(f.calls.release, 1);
    assert.deepEqual(f.state.published, { transcriptKey: key(identity, "transcript.json"), summaryKey: key(identity, "summary.json") });
    for (const [artifact, expected] of [["transcript.json", transcript], ["summary.json", summary]] as const) {
      const output = f.writes.get(key(identity, artifact));
      assert.ok(output); assert.match(output.contentType, /^application\/json(?:;|$)/);
      assert.deepEqual(JSON.parse(decoder.decode(output.body)), expected);
    }
    allKeys.push([...f.writes.keys()]);
  }
  assert.ok(allKeys[0].every((a) => !allKeys[1].includes(a)));
});

test("duplicate complete and busy claims skip without storage or provider calls", async () => {
  for (const reason of ["complete", "busy"] as const) {
    const f = fixture();
    if (reason === "complete") f.record.state = "ready";
    else f.deps.repository.claim = async () => { f.calls.claim++; return null; };
    assert.deepEqual(await processMeeting(job, f.deps), { status: "skipped", reason });
    assert.equal(f.calls.claim, 1); assert.deepEqual(f.calls.reads, []);
    assert.equal(f.calls.transcribe, 0); assert.equal(f.calls.summarize, 0); assert.equal(f.writes.size, 0);
  }
});

test("rejects invalid job identifiers and skips mismatched, deleted or stale records before provider access", async () => {
  for (const invalid of [
    { ...job, organizationId: "../org-b" }, { ...job, meetingId: "a/b" },
    { ...job, organizationId: "" }, { ...job, meetingId: "a".repeat(129) },
    { ...job, generation: 0 }, { ...job, generation: 1.5 }, { ...job, generation: Number.MAX_SAFE_INTEGER + 1 },
  ]) {
    const f = fixture(invalid);
    await assert.rejects(processMeeting(invalid, f.deps));
    assert.equal(f.calls.claim, 0); assert.deepEqual(f.calls.reads, []);
  }
  for (const change of [
    { organizationId: "org-b" }, { meetingId: "other" }, { generation: 3 }, { tombstoned: true },
    { audioKey: key({ ...job, organizationId: "org-b" }, "audio") },
    { transcriptKey: key({ ...job, generation: 1 }, "transcript.json"), state: "transcribed" as const },
    {},
  ]) {
    const f = fixture(); Object.assign(f.record, change);
    if (Object.keys(change).length === 0) f.state.current = false;
    assert.deepEqual(await processMeeting(job, f.deps), { status: "skipped", reason: "stale" });
    assert.deepEqual(f.calls.reads, []); assert.equal(f.calls.transcribe, 0); assert.equal(f.calls.summarize, 0);
    assert.equal(f.writes.size, 0); assertUnpublished(f);
  }
});

test("missing, empty and oversized audio rejects before inference, including dishonest object sizes", async () => {
  assert.equal(DEFAULT_MAX_AUDIO_BYTES, 20 * 1024 * 1024);
  for (const kind of ["missing", "empty", "declared-large", "actual-large"] as const) {
    const f = fixture(); f.deps.maxAudioBytes = 4;
    if (kind === "missing") f.objects.delete(f.record.audioKey);
    if (kind === "empty") f.objects.set(f.record.audioKey, stored(new Uint8Array()));
    if (kind === "declared-large") f.objects.set(f.record.audioKey, {
      size: 5, contentType: "audio/wav", async arrayBuffer() { assert.fail("oversized object must not be read"); },
    });
    if (kind === "actual-large") f.objects.set(f.record.audioKey, stored(new Uint8Array(5), "audio/wav", 4));
    await assert.rejects(processMeeting(job, f.deps));
    assert.equal(f.calls.claim, 1); assert.equal(f.calls.release, 1);
    assert.equal(f.calls.transcribe, 0); assert.equal(f.calls.summarize, 0); assert.equal(f.writes.size, 0); assertUnpublished(f);
  }
  const boundary = fixture(); boundary.deps.maxAudioBytes = 4;
  assert.deepEqual(await processMeeting(job, boundary.deps), { status: "ready" });
});

test("Deepgram failure cannot summarize or publish, and release failure cannot hide the original error", async () => {
  for (const releaseFails of [false, true]) {
    const f = fixture(); const failure = new Error("transcription failed");
    f.deps.transcriber.transcribe = async () => { f.calls.transcribe++; throw failure; };
    if (releaseFails) f.deps.repository.release = async () => { f.calls.release++; throw new Error("release failed"); };
    await assert.rejects(processMeeting(job, f.deps), (error) => error === failure);
    assert.equal(f.calls.transcribe, 1); assert.equal(f.calls.release, 1);
    assert.equal(f.calls.summarize, 0); assert.equal(f.writes.size, 0); assertUnpublished(f);
  }
});

test("rejects malformed normalized transcripts before summary inference or transcript persistence", async () => {
  for (const invalid of [
    { segments: [] },
    { segments: [transcript.segments[0], transcript.segments[0]] },
    { segments: [{ ...transcript.segments[0], startMs: -1 }] },
    { segments: [{ ...transcript.segments[0], endMs: Number.NaN }] },
    { segments: [{ ...transcript.segments[0], endMs: -1 }] },
    { segments: [{ ...transcript.segments[0], text: "" }] },
    { segments: [{ ...transcript.segments[0], speaker: 7 }] },
  ]) {
    const f = fixture();
    f.deps.transcriber.transcribe = async () => { f.calls.transcribe++; return invalid as Transcript; };
    await assert.rejects(processMeeting(job, f.deps));
    assert.equal(f.calls.transcribe, 1); assert.equal(f.calls.summarize, 0); assert.equal(f.calls.save, 0);
    assert.equal(f.writes.size, 0); assertUnpublished(f);
  }
});

test("rejects invalid summary JSON, schema and unsupported citations without publishing summary", async () => {
  for (const invalid of [
    "not JSON", JSON.stringify({ ...summary, overview: "" }), JSON.stringify({ ...summary, extra: "unrequested" }),
    JSON.stringify({ ...summary, decisions: [{ text: "Ship", evidence: ["nonexistent"] }] }),
    JSON.stringify({ ...summary, decisions: [{ text: "Ship", evidence: [] }] }),
    JSON.stringify({ ...summary, actions: [{ text: "Review", evidence: ["s2"] }] }),
    JSON.stringify({ ...summary, actions: [{ ...summary.actions[0], owner: 42 }] }),
    JSON.stringify({ ...summary, actions: [{ ...summary.actions[0], due: false }] }),
  ]) {
    const f = fixture(); f.deps.summarizer.summarize = async () => { f.calls.summarize++; return invalid; };
    await assert.rejects(processMeeting(job, f.deps));
    assert.equal(f.calls.transcribe, 1); assert.equal(f.calls.summarize, 1); assert.equal(f.calls.save, 1);
    assert.ok(f.objects.has(key(job, "transcript.json")));
    assert.ok(!f.writes.has(key(job, "summary.json"))); assert.equal(f.calls.ready, 0); assertUnpublished(f);
  }
});

test("deletion while either provider is in flight prevents later inference, writes and ready state", async () => {
  for (const provider of ["transcribe", "summarize"] as const) {
    const f = fixture();
    let started!: () => void; const entered = new Promise<void>((resolve) => { started = resolve; });
    let finish!: () => void; const gate = new Promise<void>((resolve) => { finish = resolve; });
    let writesAtDeletion = 0;
    if (provider === "transcribe") f.deps.transcriber.transcribe = async () => {
      f.calls.transcribe++; started(); await gate; return structuredClone(transcript);
    };
    else f.deps.summarizer.summarize = async () => {
      f.calls.summarize++; started(); await gate; return JSON.stringify(summary);
    };
    const processing = processMeeting(job, f.deps);
    // A rejected skeleton must fail the test rather than leave the handshake pending.
    await Promise.race([entered, processing.then(() => assert.fail("provider was not called"))]);
    f.state.current = false; f.record.tombstoned = true; writesAtDeletion = f.writes.size; finish();
    assert.deepEqual(await processing, { status: "skipped", reason: "stale" });
    assert.equal(f.writes.size, writesAtDeletion); assert.equal(f.calls.ready, 0);
    if (provider === "transcribe") assert.equal(f.calls.summarize, 0);
    assert.equal(f.calls.release, 1); assertUnpublished(f);
  }
});

test("a lost atomic transcript or ready commit never logically publishes private orphan artifacts", async () => {
  for (const stage of ["transcript.json", "summary.json"]) {
    const f = fixture(); const put = f.deps.storage.put;
    f.deps.storage.put = async (objectKey, object) => {
      await put(objectKey, object);
      if (objectKey === key(job, stage)) { f.state.current = false; f.record.tombstoned = true; }
    };
    assert.deepEqual(await processMeeting(job, f.deps), { status: "skipped", reason: "stale" });
    assert.ok(f.writes.has(key(job, stage))); assertUnpublished(f);
    if (stage === "transcript.json") assert.equal(f.calls.summarize, 0);
    assert.equal(f.calls.release, 1);
  }
});

test("summary retry reloads persisted transcript and does not pay for transcription again", async () => {
  const f = fixture(); const summarize = f.deps.summarizer.summarize;
  const failure = new Error("summary temporarily unavailable");
  f.deps.summarizer.summarize = async () => { f.calls.summarize++; throw failure; };
  await assert.rejects(processMeeting(job, f.deps), (error) => error === failure);
  assert.equal(f.record.state, "transcribed"); assert.equal(f.record.transcriptKey, key(job, "transcript.json"));
  assertUnpublished(f); assert.equal(f.calls.release, 1);
  f.objects.delete(f.record.audioKey); f.calls.reads.length = 0; f.deps.summarizer.summarize = summarize;
  assert.deepEqual(await processMeeting(job, f.deps), { status: "ready" });
  assert.deepEqual(f.calls.reads, [key(job, "transcript.json")]);
  assert.equal(f.calls.transcribe, 1); assert.equal(f.calls.summarize, 2); assert.equal(f.calls.release, 2);
});

test("storage failures prevent progress beyond the failed durable checkpoint", async () => {
  for (const stage of ["transcript.json", "summary.json"]) {
    const f = fixture(); const put = f.deps.storage.put; const failure = new Error("private storage unavailable");
    f.deps.storage.put = async (objectKey, object) => {
      if (objectKey === key(job, stage)) throw failure;
      await put(objectKey, object);
    };
    await assert.rejects(processMeeting(job, f.deps), (error) => error === failure);
    assert.equal(f.calls.release, 1); assert.equal(f.calls.ready, 0); assertUnpublished(f);
    if (stage === "transcript.json") { assert.equal(f.calls.save, 0); assert.equal(f.calls.summarize, 0); }
  }
});
