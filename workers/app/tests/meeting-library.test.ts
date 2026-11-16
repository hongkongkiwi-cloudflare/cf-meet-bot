import assert from "node:assert/strict";
import test from "node:test";
import type { TestContext } from "node:test";
import { DatabaseSync } from "node:sqlite";
import type { SQLInputValue } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { listMeetingPage, exportMeetingNotes } from "../src/meeting-library.ts";
import type { Database, Env, Statement } from "../src/runtime.ts";

const auth = { userId: "user", organizationId: "org", role: "member" as const };
function fixture(t: TestContext) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const directory = new URL("../../pipeline/migrations/", import.meta.url);
  const applyMigration = db.exec.bind(db);
  for (const name of readdirSync(directory).filter(name => name.endsWith(".sql")).sort()) applyMigration(readFileSync(new URL(name, directory), "utf8"));
  const binding: Database = {
    prepare(sql) {
      let args: SQLInputValue[] = [];
      const statement: Statement = {
        bind(...values) { args = values as SQLInputValue[]; return statement; },
        async first<T>() { return (db.prepare(sql).get(...args) ?? null) as T | null; },
        async all<T>() { return { results: db.prepare(sql).all(...args) as T[] }; },
        async run() { return { meta: { changes: Number(db.prepare(sql).run(...args).changes) } }; },
      }; return statement;
    },
    async batch(statements) { return Promise.all(statements.map(statement => statement.run())); },
  };
  db.exec("INSERT INTO users VALUES ('user','sub','user@example.com',1); INSERT INTO organizations (id,name) VALUES ('org','Team'),('other','Other'); INSERT INTO memberships VALUES ('org','user','member')");
  const objects = new Map<string, string>();
  let onRead = () => {};
  const env = { JOBS: binding, ARTIFACTS: { async get(key: string) { onRead(); const body = objects.get(key); return body === undefined ? null : { size: new TextEncoder().encode(body).length, async arrayBuffer() { return new TextEncoder().encode(body).buffer; } }; } } } as unknown as Env;
  function event(id: string, title = id, org = "org", status = "confirmed", start = "2030-01-01T10:00:00Z") {
    db.prepare("INSERT INTO calendar_events (organization_id,id,google_event_id,title,start_time,end_time,status,synced_at) VALUES (?,?,?,?,?,'2030-01-01T11:00:00Z',?,1)").run(org, id, id, title, start, status);
  }
  function ready(id: string, org = "org") {
    const prefix = `organizations/${org}/meetings/${id}/generations/1/`;
    db.prepare("INSERT INTO meeting_heads VALUES (?,?,1,0)").run(org, id);
    db.prepare("INSERT INTO meeting_jobs (organization_id,meeting_id,generation,state,audio_key,transcript_key,summary_key) VALUES (?,?,1,'ready',?,?,?)").run(org, id, `${prefix}audio`, `${prefix}transcript.json`, `${prefix}summary.json`);
    objects.set(`${prefix}transcript.json`, JSON.stringify({ segments: [{ id: "s1", startMs: 61234, endMs: 3723456, text: "Agreed to ship.", speaker: "Alice" }] }));
    objects.set(`${prefix}summary.json`, JSON.stringify({ overview: "Ship it.", decisions: [{ text: "Ship", evidence: ["s1"] }], actions: [{ text: "Deploy", evidence: ["s1"], owner: "Alice", due: null }] }));
  }
  return { db, env, event, ready, objects, onRead(callback: () => void) { onRead = callback; } };
}

test("library validates current membership for every role and scopes both branches to tenant", async t => {
  const f = fixture(t); f.event("local"); f.event("foreign", "Secret", "other"); f.ready("recorded"); f.ready("foreign-recording", "other");
  for (const role of ["owner", "admin", "member"]) {
    f.db.prepare("UPDATE memberships SET role = ?").run(role);
    assert.deepEqual((await listMeetingPage(f.env, auth)).meetings.map(m => m.id), ["local", "recorded"]);
  }
  f.db.exec("DELETE FROM memberships");
  await assert.rejects(listMeetingPage(f.env, auth), /membership|workspace|access/i);
});

test("keyset pagination covers tied calendar dates and recorded-only rows beyond overview cap", async t => {
  const f = fixture(t);
  for (let i = 0; i < 510; i++) f.event(`event_${String(i).padStart(3, "0")}`);
  f.ready("recorded");
  assert.equal((await listMeetingPage(f.env, auth)).meetings.length, 25);
  const ids: string[] = []; let cursor: string | undefined;
  do {
    const page = await listMeetingPage(f.env, auth, { limit: 100, cursor });
    ids.push(...page.meetings.map(m => m.id)); cursor = page.nextCursor ?? undefined;
  } while (cursor);
  assert.equal(ids.length, 511); assert.equal(new Set(ids).size, 511); assert.equal(ids.at(-1), "recorded");
});

test("title substring search treats SQL LIKE metacharacters literally and binds cursor filters", async t => {
  const f = fixture(t); f.event("a", "100%_done"); f.event("b", "100%_done too"); f.event("c", "100XXdone"); f.ready("recorded");
  const page = await listMeetingPage(f.env, auth, { query: "%_", limit: 1 });
  assert.equal(page.meetings.length, 1); assert.ok(page.nextCursor);
  assert.equal((await listMeetingPage(f.env, auth, { query: "%_", cursor: page.nextCursor!, limit: 1 })).meetings.length, 1);
  for (const options of [{ query: "other" }, { query: "%_", status: "ready" }]) await assert.rejects(listMeetingPage(f.env, auth, { ...options, cursor: page.nextCursor! }));
  await assert.rejects(listMeetingPage(f.env, { ...auth, organizationId: "other" }, { query: "%_", cursor: page.nextCursor! }));
  assert.deepEqual((await listMeetingPage(f.env, auth, { query: "' OR 1=1 --" })).meetings, []);
  assert.deepEqual((await listMeetingPage(f.env, auth, { status: "ready" })).meetings.map(m => m.id), ["recorded"]);
  await assert.rejects(listMeetingPage(f.env, auth, { status: "arbitrary" }));
});

test("library excludes deleted, tombstoned, and out-of-window meetings in both branches", async t => {
  const f = fixture(t); f.event("keep"); f.event("hidden", "Hidden", "org", "out_of_window"); f.event("deleted"); f.event("tombstone"); f.ready("tombstone"); f.ready("recorded");
  f.db.exec("INSERT INTO deleted_meetings VALUES ('org','deleted',1); UPDATE meeting_heads SET tombstoned = 1 WHERE meeting_id = 'tombstone'; UPDATE meeting_jobs SET tombstoned = 1 WHERE meeting_id = 'recorded'");
  assert.deepEqual((await listMeetingPage(f.env, auth)).meetings.map(m => m.id), ["keep"]);
});

test("notes downloads use ready artifacts with safe filenames and exact millisecond captions", async t => {
  const f = fixture(t); f.event("meeting", "Unsafe /\r\nfilename"); f.ready("meeting");
  const json = await exportMeetingNotes(f.env, auth, "meeting", "json");
  assert.equal(json.filename, "meeting.json"); assert.equal(JSON.parse(json.body).summary.overview, "Ship it.");
  const markdown = await exportMeetingNotes(f.env, auth, "meeting", "markdown");
  assert.match(markdown.body, /Ship it\./); assert.match(markdown.body, /Deploy/);
  const vtt = await exportMeetingNotes(f.env, auth, "meeting", "vtt");
  assert.match(vtt.body, /^WEBVTT\n/); assert.match(vtt.body, /00:01:01\.234 --> 01:02:03\.456/); assert.match(vtt.body, /Agreed to ship/);
  const srt = await exportMeetingNotes(f.env, auth, "meeting", "srt");
  assert.match(srt.body, /^1\n00:01:01,234 --> 01:02:03,456/);
  await assert.rejects(exportMeetingNotes(f.env, { ...auth, organizationId: "other" }, "meeting", "json"));
  f.event("pending"); await assert.rejects(exportMeetingNotes(f.env, auth, "pending", "json"));
});

test("exports fence deletion, generation changes and revoked membership during artifact reads", async t => {
  const f = fixture(t); f.ready("meeting");
  for (const mutation of [
    "INSERT INTO deleted_meetings VALUES ('org','meeting',1)",
    "UPDATE meeting_heads SET generation = 2",
    "UPDATE meeting_heads SET tombstoned = 1",
    "DELETE FROM memberships",
  ]) {
    f.db.exec("DELETE FROM deleted_meetings; UPDATE meeting_heads SET generation = 1, tombstoned = 0; INSERT OR IGNORE INTO memberships VALUES ('org','user','member')");
    let changed = false; f.onRead(() => { if (!changed) { changed = true; f.db.exec(mutation); } });
    await assert.rejects(exportMeetingNotes(f.env, auth, "meeting", "json"), mutation);
  }
});
