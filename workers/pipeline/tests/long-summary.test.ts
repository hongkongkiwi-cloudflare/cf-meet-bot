import assert from "node:assert/strict";
import test from "node:test";
import type { Summary, Transcript } from "../src/contracts.ts";
import { summarizeLongTranscript } from "../src/long-summary.ts";
import { validateSummary } from "../src/validation.ts";

const encoder = new TextEncoder();
const sectionBudget = 8000;
function transcriptWith(count: number, text = "Discuss the draft and review the remaining work. ".repeat(4)): Transcript {
  return { segments: Array.from({ length: count }, (_, index) => ({
    id: `original-${index + 1}`, startMs: index * 2000, endMs: index * 2000 + 1500,
    text, speaker: index % 2 === 0 ? "speaker-0" : null,
  })) };
}
function sectionSummary(section: Transcript): Summary {
  return { overview: `Discussion beginning at ${section.segments[0].id}.`, decisions: [], actions: [] };
}
function assertBounded(section: Transcript) {
  assert.ok(section.segments.length > 0, "sections must not be empty");
  assert.ok(encoder.encode(JSON.stringify(section)).byteLength <= sectionBudget,
    "each serialized section must fit the 8000-byte UTF-8 budget");
}
function parseSummary(raw: string, transcript: Transcript): Summary {
  const value: unknown = JSON.parse(raw);
  validateSummary(value, transcript);
  return value;
}

test("summarizes all 1000 segments in bounded sections and deterministically merges grounded results without mutation", async () => {
  const transcript = transcriptWith(1000);
  const original = structuredClone(transcript);
  assert.ok(encoder.encode(JSON.stringify(transcript)).byteLength > 16_000);
  const outputs: string[] = [];
  for (let run = 0; run < 2; run++) {
    const sections: Transcript[] = [];
    const overviews: string[] = [];
    outputs.push(await summarizeLongTranscript(transcript, async section => {
      assertBounded(section);
      sections.push(structuredClone(section));
      const overview = `Section ${sections.length} begins with ${section.segments[0].id}.`;
      overviews.push(overview);
      const evidence = section.segments.map(segment => segment.id);
      return JSON.stringify({
        overview,
        decisions: [{ text: "Review the draft.", evidence }, { text: "Review the draft.", evidence: [evidence[0]] }],
        actions: [{ text: "Review remaining work.", evidence, owner: null, due: null }],
      } satisfies Summary);
    }));
    assert.ok(sections.length > 1);
    assert.deepEqual(sections.flatMap(section => section.segments), original.segments,
      "every original segment must reach the callback once, unchanged and in order");
    const merged = parseSummary(outputs[run], transcript);
    let position = -1;
    for (const overview of overviews) {
      const next = merged.overview.indexOf(overview);
      assert.ok(next > position, "merged overview must retain every section in input order");
      position = next;
    }
    const evidence = original.segments.map(segment => segment.id);
    assert.deepEqual(merged.decisions, [{ text: "Review the draft.", evidence }]);
    assert.deepEqual(merged.actions, [{ text: "Review remaining work.", evidence, owner: null, due: null }]);
    assert.deepEqual(transcript, original);
  }
  assert.equal(outputs[0], outputs[1]);
});

test("uses UTF-8 serialized bytes rather than character count for non-ASCII sections", async () => {
  const transcript = transcriptWith(40, "會議記錄🙂\"\\\n".repeat(45));
  const sections: Transcript[] = [];
  assert.ok(encoder.encode(JSON.stringify(transcript)).byteLength > sectionBudget);
  const raw = await summarizeLongTranscript(transcript, async section => {
    assertBounded(section);
    sections.push(structuredClone(section));
    return JSON.stringify(sectionSummary(section));
  });
  parseSummary(raw, transcript);
  assert.ok(sections.length > 1);
  assert.deepEqual(sections.flatMap(section => section.segments), transcript.segments);
});

test("summarizes a tiny transcript once and preserves distinct action owners and due dates", async () => {
  const transcript = transcriptWith(1, "Review the draft. Alice will review it on 2026-12-01 and 2026-12-02; Bob on 2026-12-01. Other reviews are unassigned.");
  const original = structuredClone(transcript);
  const evidence = [transcript.segments[0].id];
  const expected: Summary = {
    overview: "Draft reviews are planned.",
    decisions: [{ text: "Review the draft.", evidence }],
    actions: [
      { text: "Review the draft.", evidence, owner: null, due: null },
      { text: "Review the draft.", evidence, owner: "Alice", due: "2026-12-01" },
      { text: "Review the draft.", evidence, owner: "Bob", due: "2026-12-01" },
      { text: "Review the draft.", evidence, owner: "Alice", due: "2026-12-02" },
    ],
  };
  let calls = 0;
  const raw = await summarizeLongTranscript(transcript, async section => {
    calls++;
    assertBounded(section);
    assert.deepEqual(section, original);
    return JSON.stringify(expected);
  });
  assert.equal(calls, 1);
  assert.deepEqual(parseSummary(raw, transcript), expected);
  assert.deepEqual(transcript, original);
});

test("rejects malformed section JSON, schema violations and citations outside the supplied section", async () => {
  const transcript = transcriptWith(1000);
  for (const invalid of ["json", "schema", "citation"] as const) {
    let calls = 0;
    await assert.rejects(summarizeLongTranscript(transcript, async section => {
      calls++;
      assertBounded(section);
      const summary = sectionSummary(section);
      if (invalid === "json") return "not JSON";
      if (invalid === "schema") return JSON.stringify({ ...summary, actions: [{ text: "Review", evidence: [section.segments[0].id] }] });
      const outside = transcript.segments.find(segment => !section.segments.some(included => included.id === segment.id));
      assert.ok(outside, "a bounded section must exclude some of this long transcript");
      return JSON.stringify({ ...summary, decisions: [{ text: "Review", evidence: [outside.id] }] });
    }));
    assert.ok(calls > 0, "the invalid response must have been returned by the callback");
  }
});

test("rejects a single segment exceeding the byte budget without splitting its identity or calling the provider", async () => {
  const transcript = transcriptWith(1, "會".repeat(3000));
  const original = structuredClone(transcript);
  assert.ok(JSON.stringify(transcript).length < sectionBudget);
  assert.ok(encoder.encode(JSON.stringify(transcript)).byteLength > sectionBudget);
  let calls = 0;
  await assert.rejects(summarizeLongTranscript(transcript, async section => {
    calls++;
    return JSON.stringify(sectionSummary(section));
  }), /segment|budget|limit|oversiz/i);
  assert.equal(calls, 0);
  assert.deepEqual(transcript, original);
});

test("propagates a later section failure instead of returning a partial summary", async () => {
  const transcript = transcriptWith(1000);
  const original = structuredClone(transcript);
  const failure = new Error("section summarization unavailable");
  let calls = 0;
  await assert.rejects(summarizeLongTranscript(transcript, async section => {
    calls++;
    assertBounded(section);
    if (calls === 2) throw failure;
    return JSON.stringify(sectionSummary(section));
  }), error => error === failure);
  assert.ok(calls >= 2);
  assert.deepEqual(transcript, original);
});
