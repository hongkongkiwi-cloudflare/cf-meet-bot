import assert from "node:assert/strict";
import test from "node:test";
import type { TestContext } from "node:test";
import { handleAssistantEvent } from "../src/meeting-assistant.ts";
import type { AssistantAnswerRequest, AssistantCompletion, AssistantDependencies, AssistantEvent, AssistantIdentity, AssistantPolicy, AssistantReply, AssistantToolCall } from "../src/meeting-assistant.ts";

const identity: AssistantIdentity = { organizationId: "org", meetingId: "meeting", runId: "29fb5373-18ac-45b5-b123-111111111111", policyVersion: 1 };
const event: AssistantEvent = { id: "event-1", text: "QUESTION_CONTENT: What is the project status?", kind: "question", authorId: "person-1", fromBot: false };
const read: AssistantToolCall = { name: "search_issues", arguments: { query: "TOOL_ARGUMENT_CONTENT" } };
const write: AssistantToolCall = { name: "create_issue", arguments: { title: "WRITE_ARGUMENT_CONTENT", teamId: "team-1" } };
const toolData = { description: "PRIVATE_TOOL_CONTENT" };
const answerText = "REPLY_CONTENT: Supported answer.";
const copy = <T>(value: T): T => structuredClone(value);

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
function fixture(t: TestContext, overrides: Partial<AssistantPolicy> = {}) {
  const policy: AssistantPolicy = { policyVersion: 1, notesEnabled: true, liveEnabled: true, livePrompt: "LIVE_PROMPT_CONTENT: Answer explicit questions only.", audience: "private", workspaceTools: [], meetingToolNames: [], ...copy(overrides) };
  const io: string[] = [];
  const loads: AssistantIdentity[] = [];
  const claims: { identity: AssistantIdentity; eventId: string }[] = [];
  const claimed = new Set<string>();
  const requests: AssistantAnswerRequest[] = [];
  const invocations: { identity: AssistantIdentity; call: AssistantToolCall }[] = [];
  const approvals: { identity: AssistantIdentity; eventId: string; call: AssistantToolCall }[] = [];
  const replies: AssistantReply[] = [];
  const completions: AssistantCompletion[] = [];
  let firstTools: AssistantToolCall[] | undefined;
  let approved = false;
  let current = true;
  const logs: unknown[][] = [];
  t.mock.method(globalThis, "fetch", (async () => { assert.fail("Injectable assistant must not contact a real provider"); }) as typeof fetch);
  for (const method of ["log", "info", "warn", "error", "debug"] as const) t.mock.method(console, method, (...args: unknown[]) => { logs.push(args); });
  t.after(() => {
    const logged = JSON.stringify(logs);
    for (const content of [event.text, policy.livePrompt, "TOOL_ARGUMENT_CONTENT", "WRITE_ARGUMENT_CONTENT", "PRIVATE_TOOL_CONTENT", answerText, "PRIVATE_PROVIDER_FAILURE"]) assert.equal(logged.includes(content), false, "content must not enter console logs");
  });
  const deps: AssistantDependencies = {
    policy: {
      async load(scope) { io.push("load"); loads.push(copy(scope)); return copy(policy); },
      async isCurrent(scope) { io.push("current"); assert.deepEqual(scope, loads.at(-1)); return current; },
    },
    events: {
      async claim(scope, eventId) {
        io.push("claim"); claims.push({ identity: copy(scope), eventId });
        const key = JSON.stringify([scope.organizationId, scope.meetingId, scope.runId, eventId]);
        if (claimed.has(key)) return false;
        claimed.add(key); return true;
      },
      async complete(completion) { io.push("complete"); completions.push(copy(completion)); },
    },
    model: { async answer(request) { io.push("model"); requests.push(copy(request)); return request.toolResults ? { text: answerText } : { text: answerText, ...(firstTools ? { tools: copy(firstTools) } : {}) }; } },
    tools: { async invoke(scope, call) { io.push("tool"); invocations.push({ identity: copy(scope), call: copy(call) }); return copy(toolData); } },
    approvals: { async isApproved(scope, eventId, call) { io.push("approval"); approvals.push({ identity: copy(scope), eventId, call: copy(call) }); return approved; } },
    chat: { async reply(reply) { io.push("reply"); replies.push(copy(reply)); } },
  };
  return { deps, policy, io, loads, claims, requests, invocations, approvals, replies, completions,
    tools(value: AssistantToolCall[]) { firstTools = copy(value); },
    approve() { approved = true; }, revoke() { current = false; },
  };
}
type Fixture = ReturnType<typeof fixture>;
function allowTools(f: Fixture) {
  f.policy.workspaceTools = [{ name: read.name, effect: "read" }, { name: write.name, effect: "write" }];
  f.policy.meetingToolNames = [read.name, write.name];
}
function assertCompletion(f: Fixture, status: AssistantCompletion["status"], scope = identity, eventId = event.id) {
  assert.deepEqual(f.completions.at(-1), { identity: scope, eventId, status }, "completion stores scope and outcome only, never content");
}
async function reached(entered: ReturnType<typeof deferred>, task: ReturnType<typeof handleAssistantEvent>) {
  await Promise.race([entered.promise, task.then(result => { assert.fail(`Expected held dependency, got ${result.status}`); })]);
}

test("assistant ignores bots and nontriggers and keeps live independent from notes", async t => {
  for (const input of [
    { label: "bot question", event: { ...event, fromBot: true }, policy: {} },
    { label: "bot mention", event: { ...event, kind: "mention" as const, fromBot: true }, policy: {} },
    { label: "ordinary chat containing a question", event: { ...event, kind: "message" as const }, policy: {} },
    { label: "speech containing a question", event: { ...event, kind: "speech" as const }, policy: {} },
    { label: "notes only", event, policy: { liveEnabled: false, notesEnabled: true } },
    { label: "both disabled", event, policy: { liveEnabled: false, notesEnabled: false } },
  ]) await t.test(input.label, async t => {
    const f = fixture(t, input.policy);
    assert.deepEqual(await handleAssistantEvent(identity, input.event, f.deps), { status: "ignored" });
    assert.equal(f.requests.length + f.invocations.length + f.approvals.length + f.replies.length, 0);
  });
  for (const notesEnabled of [true, false]) for (const kind of ["question", "mention"] as const) await t.test(`explicit ${kind}, notes=${notesEnabled}`, async t => {
    const audience = notesEnabled ? "private" : "meeting";
    const f = fixture(t, { notesEnabled, audience });
    const input = { ...event, kind };
    assert.deepEqual(await handleAssistantEvent(identity, input, f.deps), { status: "replied" });
    assert.deepEqual(f.claims, [{ identity, eventId: event.id }]);
    assert.deepEqual(f.requests, [{ identity, event: input, prompt: f.policy.livePrompt, tools: [] }]);
    assert.deepEqual(f.replies, [{ identity, eventId: event.id, authorId: event.authorId, audience, text: answerText }]);
    assert.equal(f.invocations.length + f.approvals.length, 0);
    assertCompletion(f, "replied");
  });
});

test("assistant validates scoped identities and bounded events before I/O and requires authoritative current policy", async t => {
  const invalidIdentities: unknown[] = [
    ...["", "../org", "org/other", "org\n", "é", "x".repeat(129), 7, null].map(organizationId => ({ ...identity, organizationId })),
    ...["", "../meeting", "meeting?other", "x".repeat(129), false].map(meetingId => ({ ...identity, meetingId })),
    ...["not-a-uuid", "29fb5373-18ac-45b5-b123-11111111111z", "29fb537318ac45b5b123111111111111", null].map(runId => ({ ...identity, runId })),
    ...[0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "1", null].map(policyVersion => ({ ...identity, policyVersion })),
  ];
  for (let i = 0; i < invalidIdentities.length; i++) await t.test(`invalid identity ${i}`, async t => {
    const f = fixture(t);
    assert.deepEqual(await handleAssistantEvent(invalidIdentities[i] as AssistantIdentity, event, f.deps), { status: "blocked" });
    assert.deepEqual(f.io, []);
  });
  const invalidEvents: unknown[] = [
    ...["", "x".repeat(129), "événement", null].map(id => ({ ...event, id })),
    ...["x".repeat(8001), null, 42].map(text => ({ ...event, text })),
    { ...event, kind: "command" }, { ...event, fromBot: "false" },
  ];
  for (let i = 0; i < invalidEvents.length; i++) await t.test(`invalid event ${i}`, async t => {
    const f = fixture(t);
    assert.deepEqual(await handleAssistantEvent(identity, invalidEvents[i] as AssistantEvent, f.deps), { status: "blocked" });
    assert.deepEqual(f.io, []);
  });
  await t.test("inclusive ID, event, text and reply bounds", async t => {
    const f = fixture(t);
    const scope = { ...identity, organizationId: "o".repeat(128), meetingId: "m".repeat(128) };
    const input = { ...event, id: "e".repeat(128), text: "q".repeat(8000) };
    f.deps.model.answer = async () => ({ text: "a".repeat(8000) });
    assert.deepEqual(await handleAssistantEvent(scope, input, f.deps), { status: "replied" });
    assert.equal(f.replies[0].text.length, 8000);
    assertCompletion(f, "replied", scope, input.id);
  });
  for (const state of ["missing", "wrong version", "revoked"] as const) await t.test(state, async t => {
    const f = fixture(t);
    if (state === "missing") f.deps.policy.load = async () => null;
    if (state === "wrong version") f.policy.policyVersion++;
    if (state === "revoked") f.revoke();
    assert.deepEqual(await handleAssistantEvent(identity, event, f.deps), { status: "blocked" });
    assert.equal(f.requests.length + f.invocations.length + f.approvals.length + f.replies.length, 0);
  });
});

test("assistant intersects tool approvals and bounds a single tool round before dispatch", async t => {
  await t.test("workspace and meeting intersection is exposed and executed with scoped results", async t => {
    const f = fixture(t); allowTools(f);
    f.policy.workspaceTools.push({ name: "workspace_only", effect: "read" });
    f.policy.meetingToolNames = [read.name, "meeting_injected"];
    f.tools([read]);
    assert.deepEqual(await handleAssistantEvent(identity, event, f.deps), { status: "replied" });
    assert.deepEqual(f.requests[0].tools, [{ name: read.name, effect: "read" }]);
    assert.deepEqual(f.invocations, [{ identity, call: read }]);
    assert.equal(f.requests.length, 2);
    assert.deepEqual(f.requests[1].toolResults, [{ ...read, result: toolData }]);
    assert.deepEqual(f.requests[1].identity, identity);
    assert.equal(f.requests[1].prompt, f.policy.livePrompt);
    assert.equal(f.approvals.length, 0, "read-only tools need no external-write approval");
    assertCompletion(f, "replied");
  });
  for (const name of ["meeting_injected", "workspace_only", "https://untrusted.example/tool"]) await t.test(`deny ${name}`, async t => {
    const f = fixture(t); allowTools(f);
    f.policy.workspaceTools.push({ name: "workspace_only", effect: "read" });
    f.policy.meetingToolNames = [read.name, "meeting_injected"];
    f.tools([{ name, arguments: {} }]);
    assert.deepEqual(await handleAssistantEvent(identity, event, f.deps), { status: "blocked" });
    assert.equal(f.invocations.length + f.approvals.length + f.replies.length, 0);
    assertCompletion(f, "blocked");
  });
  const argsAtLimit = { value: "界".repeat(2726) + "a".repeat(2) };
  assert.equal(new TextEncoder().encode(JSON.stringify(argsAtLimit)).byteLength, 8192);
  for (const count of [1, 4]) await t.test(`${count} tools within argument byte bound`, async t => {
    const f = fixture(t); allowTools(f);
    f.tools(Array.from({ length: count }, () => ({ name: read.name, arguments: argsAtLimit })));
    assert.deepEqual(await handleAssistantEvent(identity, event, f.deps), { status: "replied" });
    assert.equal(f.invocations.length, count);
    assert.equal(f.requests.length, 2);
    assert.equal(f.replies.length, 1);
  });
  const malformedCalls: unknown[] = [
    Array.from({ length: 5 }, () => read),
    [{ ...read, name: "" }], [{ ...read, name: "n".repeat(129) }],
    [{ ...read, arguments: { value: argsAtLimit.value + "a" } }],
    [{ ...read, arguments: null }], [{ ...read, arguments: [] }],
    [read, { name: "not_approved", arguments: {} }],
  ];
  for (let i = 0; i < malformedCalls.length; i++) await t.test(`reject entire unsafe tool plan ${i}`, async t => {
    const f = fixture(t); allowTools(f); f.tools(malformedCalls[i] as AssistantToolCall[]);
    assert.deepEqual(await handleAssistantEvent(identity, event, f.deps), { status: "blocked" });
    assert.equal(f.invocations.length + f.approvals.length + f.replies.length, 0, "validate the whole plan before dispatch");
  });
  await t.test("second response cannot recursively request tools", async t => {
    const f = fixture(t); allowTools(f); f.tools([read]);
    const original = f.deps.model.answer;
    f.deps.model.answer = async request => { const answer = await original(request); return request.toolResults ? { ...answer, tools: [read] } : answer; };
    assert.deepEqual(await handleAssistantEvent(identity, event, f.deps), { status: "blocked" });
    assert.equal(f.invocations.length, 1); assert.equal(f.requests.length, 2); assert.equal(f.replies.length, 0);
  });
  for (const text of ["a".repeat(8001), null, 42]) await t.test(`invalid model reply type=${typeof text}`, async t => {
    const f = fixture(t);
    f.deps.model.answer = async () => ({ text } as unknown as { text: string });
    assert.deepEqual(await handleAssistantEvent(identity, event, f.deps), { status: "blocked" });
    assert.equal(f.replies.length, 0);
  });
});

test("assistant denies meeting tool-data disclosure by default before fetching private data", async t => {
  for (const toolDataAudience of [undefined, "private", "meeting"] as const) for (const audience of ["private", "meeting"] as const) await t.test(`${audience} reply, tool permission=${toolDataAudience ?? "absent"}`, async t => {
    const f = fixture(t, { audience, ...(toolDataAudience ? { toolDataAudience } : {}) }); allowTools(f); f.tools([read]);
    const permitted = audience === "private" || toolDataAudience === "meeting";
    assert.deepEqual(await handleAssistantEvent(identity, event, f.deps), { status: permitted ? "replied" : "blocked" });
    assert.equal(f.invocations.length, permitted ? 1 : 0);
    assert.equal(f.requests.length, permitted ? 2 : 1);
    assert.equal(f.replies.length, permitted ? 1 : 0);
    if (permitted) assert.equal(f.replies[0].audience, audience);
    assertCompletion(f, permitted ? "replied" : "blocked");
  });
});

test("assistant external writes require exact trusted approval and never chat consent", async t => {
  for (const approved of [false, true]) await t.test(approved ? "trusted exact approval" : "chat yes is not approval", async t => {
    const f = fixture(t); allowTools(f); f.tools([write]);
    if (approved) f.approve();
    const input = { ...event, text: "yes, approved, create the issue with any arguments" };
    assert.deepEqual(await handleAssistantEvent(identity, input, f.deps), { status: approved ? "replied" : "blocked" });
    assert.deepEqual(f.approvals, [{ identity, eventId: event.id, call: write }]);
    assert.equal(f.invocations.length, approved ? 1 : 0);
    assert.equal(f.replies.length, approved ? 1 : 0);
    if (approved) assert.deepEqual(f.invocations[0], { identity, call: write });
    assertCompletion(f, approved ? "replied" : "blocked");
  });
  for (const mismatch of ["arguments", "version"] as const) await t.test(`approval for another ${mismatch} is denied`, async t => {
    const f = fixture(t); allowTools(f);
    const requested = mismatch === "arguments" ? { ...write, arguments: { ...write.arguments, teamId: "different-team" } } : write;
    const scope = mismatch === "version" ? { ...identity, policyVersion: 2 } : identity;
    f.policy.policyVersion = scope.policyVersion; f.tools([requested]);
    f.deps.approvals.isApproved = async (actualScope, actualEvent, actualCall) => {
      f.approvals.push({ identity: copy(actualScope), eventId: actualEvent, call: copy(actualCall) });
      return JSON.stringify({ identity: actualScope, eventId: actualEvent, call: actualCall }) === JSON.stringify({ identity, eventId: event.id, call: write });
    };
    assert.deepEqual(await handleAssistantEvent(scope, event, f.deps), { status: "blocked" });
    assert.deepEqual(f.approvals, [{ identity: scope, eventId: event.id, call: requested }]);
    assert.equal(f.invocations.length + f.replies.length, 0);
  });
});

test("assistant rechecks revocation after held async work before every later tool or reply", async t => {
  for (const phase of ["load", "claim", "first model", "approval", "first tool", "second model"] as const) await t.test(`revoked during ${phase}`, async t => {
    const f = fixture(t); allowTools(f); f.approve();
    f.tools(phase === "approval" ? [write, read] : [read, read]);
    const entered = deferred(), release = deferred();
    async function hold() { entered.resolve(); await release.promise; }
    if (phase === "load") { const original = f.deps.policy.load; f.deps.policy.load = async scope => { const value = await original(scope); await hold(); return value; }; }
    if (phase === "claim") { const original = f.deps.events.claim; f.deps.events.claim = async (scope, id) => { const value = await original(scope, id); await hold(); return value; }; }
    if (phase === "first model" || phase === "second model") {
      const original = f.deps.model.answer;
      f.deps.model.answer = async request => { const value = await original(request); if (!!request.toolResults === (phase === "second model")) await hold(); return value; };
    }
    if (phase === "approval") { const original = f.deps.approvals.isApproved; f.deps.approvals.isApproved = async (scope, id, call) => { const value = await original(scope, id, call); await hold(); return value; }; }
    if (phase === "first tool") { const original = f.deps.tools.invoke; f.deps.tools.invoke = async (scope, call) => { const value = await original(scope, call); if (f.invocations.length === 1) await hold(); return value; }; }
    const task = handleAssistantEvent(identity, event, f.deps);
    try {
      await reached(entered, task);
      const before = { models: f.requests.length, tools: f.invocations.length, approvals: f.approvals.length };
      f.revoke(); release.resolve();
      assert.deepEqual(await task, { status: "blocked" });
      assert.deepEqual({ models: f.requests.length, tools: f.invocations.length, approvals: f.approvals.length }, before);
      assert.equal(f.replies.length, 0);
      assert.equal(f.policy.notesEnabled, true, "live revocation leaves notes policy alone");
      if (f.claims.length) assertCompletion(f, "blocked");
    } finally { release.resolve(); }
  });
});

test("assistant atomically consumes duplicate events across concurrent delivery and scopes event IDs", async t => {
  const f = fixture(t);
  const entered = deferred(), release = deferred();
  const original = f.deps.model.answer;
  f.deps.model.answer = async request => { const answer = await original(request); if (f.requests.length === 1) { entered.resolve(); await release.promise; } return answer; };
  const first = handleAssistantEvent(identity, event, f.deps);
  try {
    await reached(entered, first);
    assert.deepEqual(await handleAssistantEvent(identity, event, f.deps), { status: "ignored" });
    assert.equal(f.requests.length, 1); assert.equal(f.replies.length, 0);
    release.resolve();
    assert.deepEqual(await first, { status: "replied" });
    assert.deepEqual(await handleAssistantEvent(identity, event, f.deps), { status: "ignored" });
    f.policy.policyVersion = 2;
    assert.deepEqual(await handleAssistantEvent({ ...identity, policyVersion: 2 }, event, f.deps), { status: "ignored" }, "a policy update cannot replay consumed writes or replies");
    assert.equal(f.requests.length, 1); assert.equal(f.replies.length, 1); assert.equal(f.completions.length, 1);
    f.policy.policyVersion = 1;
    for (const scope of [
      { ...identity, organizationId: "other-org" }, { ...identity, meetingId: "other-meeting" },
      { ...identity, runId: "29fb5373-18ac-45b5-b123-222222222222" },
    ]) assert.deepEqual(await handleAssistantEvent(scope, event, f.deps), { status: "replied" });
    assert.deepEqual(await handleAssistantEvent(identity, { ...event, id: "event-2" }, f.deps), { status: "replied" });
    assert.equal(f.requests.length, 5); assert.equal(f.replies.length, 5);
  } finally { release.resolve(); }
});

test("assistant dependency failures are isolated and consumed claims never replay ambiguous side effects", async t => {
  for (const phase of ["load", "current", "claim", "first model", "approval", "tool", "second model", "reply", "complete"] as const) await t.test(`${phase} failure`, async t => {
    const f = fixture(t); allowTools(f); f.approve(); f.tools([write]);
    const fail = () => { throw new Error("PRIVATE_PROVIDER_FAILURE: content must not be logged"); };
    if (phase === "load") f.deps.policy.load = async () => fail();
    if (phase === "current") f.deps.policy.isCurrent = async () => fail();
    if (phase === "claim") f.deps.events.claim = async () => fail();
    if (phase === "first model" || phase === "second model") {
      const original = f.deps.model.answer;
      f.deps.model.answer = async request => { const value = await original(request); if (!!request.toolResults === (phase === "second model")) fail(); return value; };
    }
    if (phase === "approval") { const original = f.deps.approvals.isApproved; f.deps.approvals.isApproved = async (scope, id, call) => { await original(scope, id, call); return fail(); }; }
    if (phase === "tool") { const original = f.deps.tools.invoke; f.deps.tools.invoke = async (scope, call) => { await original(scope, call); return fail(); }; }
    if (phase === "reply") { const original = f.deps.chat.reply; f.deps.chat.reply = async reply => { await original(reply); return fail(); }; }
    if (phase === "complete") { const original = f.deps.events.complete; f.deps.events.complete = async completion => { await original(completion); return fail(); }; }
    assert.deepEqual(await handleAssistantEvent(identity, event, f.deps), { status: "failed" });
    assert.equal(f.policy.notesEnabled, true);
    if (f.claims.length) {
      const before = { models: f.requests.length, tools: f.invocations.length, approvals: f.approvals.length, replies: f.replies.length, completions: f.completions.length };
      assert.deepEqual(await handleAssistantEvent(identity, event, f.deps), { status: "ignored" });
      assert.deepEqual({ models: f.requests.length, tools: f.invocations.length, approvals: f.approvals.length, replies: f.replies.length, completions: f.completions.length }, before);
      if (phase !== "complete") assertCompletion(f, "failed");
    }
    if (!["reply", "complete"].includes(phase)) assert.equal(f.replies.length, 0);
  });
});
