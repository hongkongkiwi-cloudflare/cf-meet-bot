import assert from "node:assert/strict";
import test from "node:test";
import type { TestContext } from "node:test";
import { DatabaseSync } from "node:sqlite";
import type { SQLInputValue } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { saveTokens } from "../src/auth.ts";
import type { AuthSession } from "../src/auth.ts";
import { approveAction } from "../src/linear.ts";
import { exportNotes } from "../src/note-exports.ts";
import { saveSettings } from "../src/settings.ts";
import { exportMeetingNotes } from "../src/meeting-library.ts";
import type { MeetingExportFormat } from "../src/meeting-library.ts";
import { approvalKey, DEFAULT_SETTINGS } from "../src/security.ts";
import { notesExportKey } from "../src/sharing-policy.ts";
import { HttpError } from "../src/runtime.ts";
import type { Database, Env, Statement } from "../src/runtime.ts";

const auth: AuthSession = { userId: "user", organizationId: "org", role: "owner", tokenHash: "session", email: "owner@example.test", organizationName: "Workspace", csrfToken: "csrf" };
const prefix = "organizations/org/meetings/meeting/generations/1/";
const team = "11111111-1111-4111-8111-111111111111";
const oldDoc = "https://docs.google.com/document/d/legacy_document/edit";
const oldIssue = "https://linear.app/example/issue/OLD-1/original";
const legacyLinearKey = JSON.stringify(["org", "meeting", 1, 0]);
const legacyDocKey = JSON.stringify(["org", "meeting", 1, "google-doc", "drive"]);
const legacySlackKey = JSON.stringify(["org", "meeting", 1, "slack", "T123_C123"]);
const transcript = { segments: [
  { id: "s1", startMs: 123, endMs: 1250, text: "Original plan.", speaker: null },
  { id: "s2", startMs: 61234, endMs: 3723456, text: "Original deployment.", speaker: "speaker-0" },
] };
const summary = { overview: "Original overview.", decisions: [{ text: "Original decision.", evidence: ["s1"] }], actions: [{ text: "Original action.", evidence: ["s1"], owner: null, due: null }] };
function revised(revision: number) {
  return {
    transcript: { segments: [{ ...transcript.segments[0], text: `Reviewed plan ${revision}.`, speaker: "Alice" }, { ...transcript.segments[1], text: `Reviewed deployment ${revision}.`, speaker: "Bob" }] },
    summary: { overview: `Reviewed overview ${revision}.`, decisions: [{ text: `Reviewed decision ${revision}.`, evidence: ["s2"] }], actions: [{ text: `Reviewed action ${revision}.`, evidence: ["s2"], owner: "Bob", due: "2031-01-20" }] },
  };
}
// Extended call types exercise the trailing revision argument on the pre-revision API too.
const approveRevision = approveAction as (...args: [...Parameters<typeof approveAction>, expectedRevision?: number]) => ReturnType<typeof approveAction>;
const exportRevision = exportNotes as (...args: [...Parameters<typeof exportNotes>, expectedRevision?: number]) => ReturnType<typeof exportNotes>;
const actionKey = approvalKey as (...args: [...Parameters<typeof approvalKey>, revision?: number]) => string;
const noteKey = notesExportKey as (...args: [...Parameters<typeof notesExportKey>, revision?: number]) => string;
function status(...statuses: number[]) { return (error: unknown) => error instanceof HttpError && statuses.includes(error.status); }
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
type ProviderStep = "linear" | "create" | "insert" | "slack";
type ExportKind = "linear" | "google-doc" | "slack";

async function fixture(t: TestContext, legacy = false) {
  const sqlite = new DatabaseSync(":memory:");
  t.after(() => sqlite.close());
  const directory = new URL("../../pipeline/migrations/", import.meta.url);
  const migrations = readdirSync(directory).filter(name => name.endsWith(".sql")).sort();
  for (const name of migrations.filter(name => Number(name.slice(0, 4)) <= 17)) sqlite.exec(readFileSync(new URL(name, directory), "utf8"));
  class Query implements Statement {
    readonly sql: string;
    values: SQLInputValue[] = [];
    constructor(sql: string) { this.sql = sql; }
    bind(...values: unknown[]) { this.values = values as SQLInputValue[]; return this; }
    async first<T>() { return (sqlite.prepare(this.sql).get(...this.values) ?? null) as T | null; }
    async all<T>() { return { results: sqlite.prepare(this.sql).all(...this.values) as T[] }; }
    execute() { return { meta: { changes: Number(sqlite.prepare(this.sql).run(...this.values).changes) } }; }
    async run() { return this.execute(); }
  }
  const db: Database = { prepare: sql => new Query(sql), async batch(queries) {
    sqlite.exec("BEGIN");
    try { const result = queries.map(query => (query as Query).execute()); sqlite.exec("COMMIT"); return result; }
    catch (error) { sqlite.exec("ROLLBACK"); throw error; }
  } };
  sqlite.exec(`INSERT INTO users VALUES ('user','sub','owner@example.test',1);
    INSERT INTO organizations (id,name) VALUES ('org','Workspace'),('other','Other');
    INSERT INTO memberships VALUES ('org','user','owner');
    INSERT INTO meeting_heads (organization_id,meeting_id,generation,tombstoned) VALUES ('org','meeting',1,0);
    INSERT INTO meeting_jobs (organization_id,meeting_id,generation,state,audio_key,transcript_key,summary_key)
      VALUES ('org','meeting',1,'ready','${prefix}audio','${prefix}transcript.json','${prefix}summary.json')`);
  sqlite.prepare("INSERT INTO organization_settings (organization_id,model,prompt,language,linear_json) VALUES (?,?,?,?,?)")
    .run("org", DEFAULT_SETTINGS.model, DEFAULT_SETTINGS.prompt, DEFAULT_SETTINGS.language, JSON.stringify({ teamId: team, projectId: null, assigneeId: null, labelIds: [] }));
  const objects = new Map<string, string>([[`${prefix}transcript.json`, JSON.stringify(transcript)], [`${prefix}summary.json`, JSON.stringify(summary)]]);
  let onRead = async (_key: string) => {};
  const env: Env = { JOBS: db, ARTIFACTS: { async get(key) {
    const body = objects.get(key);
    await onRead(key);
    if (body === undefined) return null;
    const bytes = new TextEncoder().encode(body);
    return { size: bytes.byteLength, async arrayBuffer() { return Uint8Array.from(bytes).buffer; } };
  } }, APP_ORIGIN: "https://app.example.test", GOOGLE_CLIENT_ID: "client", GOOGLE_CLIENT_SECRET: "local-secret",
    LINEAR_CLIENT_ID: "linear-client", LINEAR_CLIENT_SECRET: "local-secret", TOKEN_ENCRYPTION_KEY: btoa("k".repeat(32)) };
  for (const provider of ["linear", "google_drive", "slack"] as const) {
    await saveTokens(env, "org", provider, { access_token: "local-provider-token", expires_at: Date.now() + 3600_000, scope: "test" });
  }
  sqlite.exec(`UPDATE oauth_connections SET metadata_json = '{"teamId":"T123"}' WHERE provider = 'slack'`);
  if (legacy) {
    sqlite.prepare("INSERT INTO linear_exports (operation_key,organization_id,meeting_id,generation,action_index,status,claim_id,lease_until,issue_id,issue_url,created_at) VALUES (?,'org','meeting',1,0,'succeeded','legacy-linear',1,'legacy-issue',?,1)")
      .run(legacyLinearKey, oldIssue);
    const insert = sqlite.prepare(`INSERT INTO note_exports (operation_key,organization_id,meeting_id,generation,kind,destination,fingerprint,status,claim_id,lease_until,provider_version,external_id,url,created_at)
      SELECT ?,'org','meeting',1,?,?,?,'succeeded',?,1,version,?,?,1 FROM oauth_connections WHERE organization_id = 'org' AND provider = ?`);
    insert.run(legacyDocKey, "google-doc", "drive", "legacy-doc-fingerprint", "legacy-doc-claim", "legacy_document", oldDoc, "google_drive");
    insert.run(legacySlackKey, "slack", "T123_C123", "legacy-slack-fingerprint", "legacy-slack-claim", "1.000001", oldDoc, "slack");
  }
  const preserved = {
    linear: sqlite.prepare("SELECT operation_key,status,claim_id,lease_until,issue_id,issue_url,created_at FROM linear_exports ORDER BY operation_key").all().map(row => ({ ...row })),
    notes: sqlite.prepare("SELECT operation_key,kind,destination,fingerprint,status,claim_id,lease_until,provider_version,external_id,url,created_at FROM note_exports ORDER BY operation_key").all().map(row => ({ ...row })),
  };
  for (const name of migrations.filter(name => Number(name.slice(0, 4)) > 17)) sqlite.exec(readFileSync(new URL(name, directory), "utf8"));
  const calls: Array<{ step: ProviderStep; body: Record<string, any> }> = [];
  const unexpected: string[] = [];
  t.after(() => assert.deepEqual(unexpected, [], "Only the three explicitly mocked export providers may be contacted"));
  let onProvider = async (_step: ProviderStep) => {};
  let docCount = 0, issueCount = 0;
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const target = String(input), body = JSON.parse(String(init?.body ?? "{}"));
    if (target === "https://api.linear.app/graphql" && init?.method === "POST") {
      const query = String(body.query);
      if (query.startsWith("mutation ApproveAction")) {
        calls.push({ step: "linear", body });
        const number = ++issueCount;
        await onProvider("linear");
        return Response.json({ data: { issueCreate: { success: true, issue: { id: `issue_${number}`, url: `https://linear.app/example/issue/REV-${number}/reviewed` } } } });
      }
      const connection = (nodes: unknown[]) => ({ nodes, pageInfo: { hasNextPage: false, endCursor: null } });
      if (query.includes("teams(first:")) { calls.push({ step: "linear", body }); return Response.json({ data: { teams: connection([{ id: team, name: "Team" }]) } }); }
      for (const field of ["projects", "members", "labels"]) if (query.includes(`${field}(first:`)) {
        calls.push({ step: "linear", body }); return Response.json({ data: { team: { [field]: connection([]) } } });
      }
    }
    if (target === "https://docs.googleapis.com/v1/documents" && init?.method === "POST") {
      calls.push({ step: "create", body }); const id = `revision_document_${++docCount}`;
      await onProvider("create"); return Response.json({ documentId: id });
    }
    const document = /^https:\/\/docs\.googleapis\.com\/v1\/documents\/(revision_document_\d+):batchUpdate$/.exec(target);
    if (document && init?.method === "POST") {
      calls.push({ step: "insert", body }); await onProvider("insert"); return Response.json({ documentId: document[1], replies: [{}] });
    }
    if (target === "https://slack.com/api/chat.postMessage" && init?.method === "POST") {
      calls.push({ step: "slack", body }); await onProvider("slack"); return Response.json({ ok: true, channel: body.channel, ts: `${calls.length}.000001` });
    }
    unexpected.push(`${init?.method} ${target}`);
    throw new Error("Unexpected local provider request");
  });
  function publish(revision: number) {
    const value = revised(revision);
    for (const [name, artifact] of [["transcript", value.transcript], ["summary", value.summary]] as const) {
      const key = `${prefix}revisions/${revision}/${name}.json`;
      assert.ok(!objects.has(key), "Published revision artifacts must remain immutable");
      objects.set(key, JSON.stringify(artifact));
    }
    sqlite.prepare(`INSERT INTO meeting_revisions (organization_id,meeting_id,generation,revision,expected_revision,idempotency_key,payload_digest,status)
      VALUES ('org','meeting',1,?,?,?,?,'ready')`).run(revision, revision - 1, `edit_${revision}`, `fixture_digest_${revision}`);
    sqlite.prepare(`INSERT INTO meeting_revision_heads (organization_id,meeting_id,generation,revision) VALUES ('org','meeting',1,?)
      ON CONFLICT (organization_id,meeting_id,generation) DO UPDATE SET revision = excluded.revision`).run(revision);
    return value;
  }
  function run(kind: ExportKind, revision?: number): Promise<{ status: string; issueUrl?: string; url?: string }> {
    return kind === "linear"
      ? approveRevision(env, "org", "meeting", 0, 1, false, auth.userId, revision)
      : exportRevision(env, auth, "meeting", 1, kind, false, revision);
  }
  function creates() { return calls.filter(call => call.step !== "linear" || String(call.body.query).startsWith("mutation ApproveAction")); }
  await saveSettings(env, "org", { ...DEFAULT_SETTINGS, linear: { teamId: team, projectId: null, assigneeId: null, labelIds: [] }, slackChannel: "C123" });
  return { env, sqlite, objects, calls, preserved, publish, run, creates,
    onRead(callback: typeof onRead) { onRead = callback; }, onProvider(callback: typeof onProvider) { onProvider = callback; } };
}

test("explicit revision approval exports the reviewed action and Google Docs text", async t => {
  for (const kind of ["linear", "google-doc"] as const) await t.test(kind, async t => {
    const f = await fixture(t), current = f.publish(1), original = new Map(f.objects);
    assert.equal((await f.run(kind, 1)).status, "succeeded");
    if (kind === "linear") {
      const input = f.calls.find(call => String(call.body.query).startsWith("mutation ApproveAction"))!.body.variables.input;
      assert.equal(input.title, current.summary.actions[0].text);
      assert.equal(input.description, `${current.summary.actions[0].text}\n\nTranscript evidence: s2`);
      assert.equal(input.teamId, team);
      assert.doesNotMatch(input.description, /Original|s1/);
    } else {
      const text = f.calls.find(call => call.step === "insert")!.body.requests[0].insertText.text;
      assert.equal(text, "Recorded meeting\n\nReviewed overview 1.\n\nDecisions\n- Reviewed decision 1. [s2]\n\nActions\n- Reviewed action 1. [s2] (owner: Bob) (due: 2031-01-20)\n");
      assert.doesNotMatch(text, /Original|\[s1\]/);
    }
    assert.deepEqual(f.objects, original, "Exports must not rewrite original or revision artifacts");
  });
});

test("stale, omitted, and invalid revision approvals stop before any provider request", async t => {
  for (const kind of ["linear", "google-doc", "slack"] as const) await t.test(kind, async t => {
    const f = await fixture(t, true); f.publish(1);
    for (const revision of [undefined, 0, 2, -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      await assert.rejects(f.run(kind, revision), status(400, 409), `revision ${revision}`);
      assert.deepEqual(f.calls, [], "Rejected approval must not even query provider options");
    }
    f.sqlite.exec("UPDATE meeting_revision_heads SET revision = 0");
    await assert.rejects(f.run(kind, -1), status(400, 409), "Negative revisions are invalid even at the legacy head");
    assert.deepEqual(f.calls, []);
  });
});

test("revision identities preserve legacy exports and allow independent idempotent revision exports", async t => {
  await t.test("legacy key bytes stay stable and revision identities cannot collide", () => {
    assert.equal(approvalKey("org", "meeting", 1, 0), legacyLinearKey);
    assert.equal(actionKey("org", "meeting", 1, 0, 0), legacyLinearKey);
    assert.equal(notesExportKey("org", "meeting", 1, "google-doc", "drive"), legacyDocKey);
    assert.equal(noteKey("org", "meeting", 1, "google-doc", "drive", 0), legacyDocKey);
    assert.equal(noteKey("org", "meeting", 1, "slack", "T123_C123", 0), legacySlackKey);
    const keys = [0, 1, 2].flatMap(revision => [actionKey("org", "meeting", 1, 0, revision), noteKey("org", "meeting", 1, "google-doc", "drive", revision), noteKey("org", "meeting", 1, "slack", "T123_C123", revision)]);
    assert.equal(new Set(keys).size, keys.length, "Revision is part of each export identity");
    assert.equal(actionKey("org", "meeting", 1, 0, 1), actionKey("org", "meeting", 1, 0, 1));
    for (const invalid of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      assert.throws(() => actionKey("org", "meeting", 1, 0, invalid));
      assert.throws(() => noteKey("org", "meeting", 1, "google-doc", "drive", invalid));
    }
  });
  await t.test("populated pre-revision ledgers survive later migrations and omitted revision reuses them", async t => {
    const f = await fixture(t, true);
    assert.deepEqual(f.sqlite.prepare("SELECT operation_key,status,claim_id,lease_until,issue_id,issue_url,created_at FROM linear_exports ORDER BY operation_key").all().map(row => ({ ...row })), f.preserved.linear);
    assert.deepEqual(f.sqlite.prepare("SELECT operation_key,kind,destination,fingerprint,status,claim_id,lease_until,provider_version,external_id,url,created_at FROM note_exports ORDER BY operation_key").all().map(row => ({ ...row })), f.preserved.notes);
    assert.deepEqual(await f.run("linear"), { status: "succeeded", issueUrl: oldIssue });
    assert.deepEqual(await f.run("google-doc"), { status: "succeeded", url: oldDoc });
    assert.deepEqual(await f.run("slack"), { status: "succeeded", url: oldDoc });
    assert.deepEqual(f.calls, []);
  });
  await t.test("revision zero, one, and two exports coexist and repeated approval never writes twice", async t => {
    const f = await fixture(t, true);
    for (const revision of [1, 2]) {
      f.publish(revision);
      for (const kind of ["linear", "google-doc", "slack"] as const) {
        const result = await f.run(kind, revision);
        assert.equal(result.status, "succeeded", `${kind} revision ${revision}`);
        const count = f.calls.length;
        assert.deepEqual(await f.run(kind, revision), result);
        assert.equal(f.calls.length, count, "Idempotent approval must not call a provider again");
      }
    }
    assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM linear_exports").get()!.n, 3);
    assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM note_exports").get()!.n, 6);
    assert.equal(f.creates().filter(call => call.step === "linear").length, 2);
    assert.equal(f.creates().filter(call => call.step === "create").length, 2);
    assert.equal(f.creates().filter(call => call.step === "slack").length, 2);
    assert.equal(f.sqlite.prepare("SELECT issue_url FROM linear_exports WHERE operation_key = ?").get(legacyLinearKey)!.issue_url, oldIssue);
    assert.equal(f.sqlite.prepare("SELECT url FROM note_exports WHERE operation_key = ?").get(legacyDocKey)!.url, oldDoc);
  });
});

test("Slack uses the approved revision's document and provider-time revision changes cannot succeed", async t => {
  await t.test("a prior document cannot satisfy approval for a newer revision", async t => {
    const f = await fixture(t, true); f.publish(1);
    await assert.rejects(f.run("slack", 1), status(409));
    assert.equal(f.calls.length, 0, "A legacy document cannot authorize a revised Slack link");
    const first = await f.run("google-doc", 1);
    assert.equal(first.status, "succeeded");
    assert.equal((await f.run("slack", 1)).status, "succeeded");
    assert.equal(f.calls.find(call => call.step === "slack")!.body.text, `Recorded meeting\n${first.url}`);
    f.publish(2);
    const before = f.calls.length;
    await assert.rejects(f.run("slack", 2), status(409));
    assert.equal(f.calls.length, before, "Revision one cannot provide revision two's document");
    const second = await f.run("google-doc", 2);
    assert.equal(second.status, "succeeded");
    assert.notEqual(second.url, first.url);
    assert.equal((await f.run("slack", 2)).status, "succeeded");
    assert.equal(f.calls.filter(call => call.step === "slack").at(-1)!.body.text, `Recorded meeting\n${second.url}`);
  });
  for (const step of ["linear", "create", "insert", "slack"] as const) await t.test(`revision changes during ${step}`, { timeout: 5000 }, async t => {
    const f = await fixture(t);
    if (step === "slack") assert.equal((await f.run("google-doc", 0)).status, "succeeded");
    const started = deferred(), release = deferred();
    f.onProvider(async current => { if (current === step) { started.resolve(); await release.promise; } });
    const kind = step === "linear" ? "linear" : step === "slack" ? "slack" : "google-doc";
    const pending = f.run(kind, 0);
    pending.catch(() => {});
    try {
      await Promise.race([started.promise, pending.then(() => assert.fail("Export finished without reaching the awaited provider write"))]);
      f.publish(1);
    } finally { release.resolve(); }
    assert.equal((await pending).status, "unknown", "An external write cannot publish success after the approved revision changes");
    if (step === "create") assert.equal(f.calls.filter(call => call.step === "insert").length, 0, "Do not insert stale content after document creation");
    const table = kind === "linear" ? "linear_exports" : "note_exports";
    assert.equal(f.sqlite.prepare(`SELECT count(*) AS n FROM ${table} WHERE status = 'succeeded'${kind === "slack" ? " AND kind = 'slack'" : ""}`).get()!.n, 0);
  });
});

test("downloads render the current revision in every format and retain private-read fences", async t => {
  for (const format of ["json", "markdown", "vtt", "srt"] as const) await t.test(format, async t => {
    const f = await fixture(t), current = f.publish(1), original = new Map(f.objects);
    const download = await exportMeetingNotes(f.env, auth, "meeting", format);
    assert.equal(download.filename, `meeting.${format === "markdown" ? "md" : format}`);
    if (format === "json") {
      const value = JSON.parse(download.body);
      assert.equal(value.revision, 1);
      assert.deepEqual(value.transcript, current.transcript);
      assert.deepEqual(value.summary, current.summary);
      assert.equal(value.meeting.generation, 1);
    } else if (format === "markdown") {
      assert.match(download.body, /Reviewed overview 1\./);
      assert.match(download.body, /Reviewed decision 1\. \[s2\]/);
      assert.match(download.body, /Reviewed action 1\. \[s2\].*owner: Bob.*due: 2031-01-20/);
      assert.match(download.body, /Alice: Reviewed plan 1\./);
      assert.match(download.body, /Bob: Reviewed deployment 1\./);
    } else {
      const separator = format === "vtt" ? "." : ",";
      assert.ok(download.body.includes(`00:00:00${separator}123 --> 00:00:01${separator}250`));
      assert.ok(download.body.includes(`00:01:01${separator}234 --> 01:02:03${separator}456`));
      assert.match(download.body, /Alice: Reviewed plan 1\./);
      assert.match(download.body, /Bob: Reviewed deployment 1\./);
      if (format === "vtt") assert.match(download.body, /^WEBVTT\n/);
      else assert.match(download.body, /^1\n/);
    }
    assert.doesNotMatch(download.body, /Original/);
    assert.deepEqual(f.objects, original);
  });
  const mutations = [
    ["membership revoked", (f: Awaited<ReturnType<typeof fixture>>) => f.sqlite.exec("DELETE FROM memberships")],
    ["meeting deleted", (f: Awaited<ReturnType<typeof fixture>>) => f.sqlite.exec("INSERT INTO deleted_meetings VALUES ('org','meeting',1)")],
    ["revision changes", (f: Awaited<ReturnType<typeof fixture>>) => { f.publish(1); }],
  ] as const;
  for (const [name, mutate] of mutations) await t.test(name, async t => {
    for (const format of ["json", "markdown", "vtt", "srt"] satisfies MeetingExportFormat[]) {
      const f = await fixture(t);
      let changed = false;
      f.onRead(async () => { if (!changed) { changed = true; mutate(f); } });
      await assert.rejects(exportMeetingNotes(f.env, auth, "meeting", format), status(403, 404, 409), `${name} during ${format}`);
      assert.ok(changed, "The fence must be exercised during an actual artifact read");
      assert.deepEqual(f.calls, []);
    }
  });
});
