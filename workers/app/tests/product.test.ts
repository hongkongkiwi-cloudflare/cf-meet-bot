import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import worker from "../src/index.ts";
import { accessToken, decryptTokens, encryptTokens, saveTokens, startOAuth, callbackOAuth } from "../src/auth.ts";
import { approveAction } from "../src/linear.ts";
import { syncCalendar } from "../src/meetings.ts";
import { testMcp } from "../src/mcp.ts";
import { hash } from "../src/runtime.ts";
import type { Database, Env, Statement } from "../src/runtime.ts";
import { DEFAULT_SETTINGS } from "../src/security.ts";
import { saveSettings, settings } from "../src/settings.ts";
import { exportNotes, noteExportStatuses } from "../src/note-exports.ts";
import { acceptInvitation, inviteMember, transferOwnership } from "../src/workspaces.ts";
import type { AuthSession } from "../src/auth.ts";
function fixture() {
  const sqlite = new DatabaseSync(":memory:");
  const migrations = new URL("../../pipeline/migrations/", import.meta.url);
  const names = readdirSync(migrations).filter(name => name.endsWith(".sql")).sort();
  const applyMigration = sqlite.exec.bind(sqlite);
  for (const name of names) applyMigration(readFileSync(new URL(name, migrations), "utf8"));
  class Query implements Statement {
    values: unknown[] = [];
    readonly sql: string;
    constructor(sql: string) { this.sql = sql; }
    bind(...values: unknown[]) { this.values = values; return this; }
    first<T>() { return Promise.resolve((sqlite.prepare(this.sql).get(...this.values as never[]) ?? null) as T | null); }
    all<T>() { return Promise.resolve({ results: sqlite.prepare(this.sql).all(...this.values as never[]) as T[] }); }
    run() { return Promise.resolve({ meta: { changes: Number(sqlite.prepare(this.sql).run(...this.values as never[]).changes) } }); }
  }
  let batchTail: Promise<unknown> = Promise.resolve();
  const db: Database = { prepare: sql => new Query(sql), batch(queries) {
    const result = batchTail.then(async () => {
      sqlite.exec("BEGIN");
      try { const result = []; for (const query of queries) result.push(await query.run()); sqlite.exec("COMMIT"); return result; }
      catch (error) { sqlite.exec("ROLLBACK"); throw error; }
    });
    batchTail = result.catch(() => {});
    return result;
  } };
  sqlite.exec(`INSERT INTO users VALUES ('u','google-sub','person@example.com',1); INSERT INTO organizations VALUES ('org','Personal','u'); INSERT INTO memberships VALUES ('org','u','owner');`);
  const env: Env = { JOBS: db, ARTIFACTS: { async get() { return null; } }, APP_ORIGIN: "https://app.example.com", GOOGLE_CLIENT_ID: "google-client", GOOGLE_CLIENT_SECRET: "google-secret", LINEAR_CLIENT_ID: "linear-client", LINEAR_CLIENT_SECRET: "linear-secret", TOKEN_ENCRYPTION_KEY: btoa("k".repeat(32)) };
  return { sqlite, env };
}
async function signed(f: ReturnType<typeof fixture>, role = "owner") {
  const token = "s".repeat(43);
  await f.env.JOBS.prepare("UPDATE memberships SET role = ? WHERE organization_id = 'org'").bind(role).run();
  await f.env.JOBS.prepare("INSERT INTO sessions VALUES (?, 'u', 'org', 'csrf', ?)").bind(await hash(token), Date.now() + 60_000).run();
  return { cookie: `__Host-session=${token}`, origin: f.env.APP_ORIGIN, "x-csrf-token": "csrf", "content-type": "application/json" };
}
async function connect(env: Env, provider: "google" | "linear", expires = Date.now() + 3600_000) {
  await saveTokens(env, "org", provider, { access_token: "access-secret", refresh_token: "refresh-secret", expires_at: expires, scope: provider === "linear" ? "read issues:create" : "https://www.googleapis.com/auth/calendar.events.readonly" });
}
function mockFetch(fn: typeof fetch) { const original = globalThis.fetch; globalThis.fetch = fn; return () => { globalThis.fetch = original; }; }
test("note-export migration preserves populated encrypted connections and pending OAuth states", async () => {
  const f = fixture();
  const encrypted = await encryptTokens(f.env, "org", "linear", { access_token: "preserved-secret", expires_at: 123, scope: "read" });
  const db = new DatabaseSync(":memory:");
  for (const name of ["0001_meeting_jobs.sql", "0002_processing_failures.sql", "0003_capture_ingestion.sql", "0004_product.sql", "0005_workspaces.sql"]) db.exec(readFileSync(new URL(`../../pipeline/migrations/${name}`, import.meta.url), "utf8"));
  db.exec("INSERT INTO users VALUES ('u','sub','person@example.com',1); INSERT INTO organizations VALUES ('org','Personal','u')");
  db.prepare("INSERT INTO oauth_connections (organization_id, provider, encrypted_tokens, version, refresh_claim, refresh_until, sync_claim, sync_until, mcp_enabled, mcp_status) VALUES ('org','linear',?,'version','refresh',123,'sync',456,1,'connected')").run(encrypted);
  db.exec("INSERT INTO oauth_states VALUES ('hash','linear','linear','session','org','verifier','nonce',1234)");
  db.exec(readFileSync(new URL("../../pipeline/migrations/0006_note_exports.sql", import.meta.url), "utf8"));
  const row = db.prepare("SELECT * FROM oauth_connections").get()!;
  assert.equal(row.encrypted_tokens, encrypted); assert.equal(row.version, "version"); assert.equal(row.refresh_claim, "refresh"); assert.equal(row.sync_claim, "sync"); assert.equal(row.mcp_enabled, 1); assert.equal(row.metadata_json, "{}");
  assert.equal((await decryptTokens(f.env, "org", "linear", row.encrypted_tokens as string)).access_token, "preserved-secret");
  assert.equal(db.prepare("SELECT nonce FROM oauth_states WHERE state_hash = 'hash'").get()!.nonce, "nonce");
  assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name LIKE '%previous'").get()!.n, 0);
  db.close(); f.sqlite.close();
});
test("unauthenticated session and new workspace are honestly empty; CSRF and cross-org lookup fail closed", async () => {
  const f = fixture();
  assert.deepEqual(await (await worker.fetch(new Request(`${f.env.APP_ORIGIN}/api/session`), f.env)).json(), { user: null });
  assert.equal((await worker.fetch(new Request(`${f.env.APP_ORIGIN}/api/overview`), f.env)).status, 401);
  const headers = await signed(f);
  const overview = await (await worker.fetch(new Request(`${f.env.APP_ORIGIN}/api/overview`, { headers }), f.env)).json() as any;
  assert.deepEqual(overview.meetings, []); assert.equal(overview.connections.google.connected, false);
  assert.equal((await worker.fetch(new Request(`${f.env.APP_ORIGIN}/api/settings`, { method: "POST", headers: { cookie: headers.cookie }, body: "{}" }), f.env)).status, 403);
  assert.equal((await worker.fetch(new Request(`${f.env.APP_ORIGIN}/api/settings`, { method: "POST", headers: { ...headers, origin: "https://evil.example" }, body: "{}" }), f.env)).status, 403);
  f.sqlite.exec("INSERT INTO organizations VALUES ('other','Other',NULL); INSERT INTO calendar_events (organization_id,id,google_event_id,title,start_time,end_time,meet_url,status,synced_at) VALUES ('other','secret','event','private','2026-11-14','2026-11-15',NULL,'confirmed',1)");
  assert.equal((await worker.fetch(new Request(`${f.env.APP_ORIGIN}/api/meetings/secret`, { headers }), f.env)).status, 404);
  f.sqlite.close();
});
test("settings inherit overrides and mutation authorization uses stored membership", async () => {
  const f = fixture(); const headers = await signed(f);
  const configuration = { ...DEFAULT_SETTINGS, linear: { teamId: null, projectId: null, assigneeId: null, labelIds: [] } };
  assert.equal((await worker.fetch(new Request(`${f.env.APP_ORIGIN}/api/settings`, { method: "POST", headers, body: JSON.stringify(configuration) }), f.env)).status, 200);
  f.sqlite.exec("INSERT INTO calendar_events (organization_id,id,google_event_id,title,start_time,end_time,meet_url,status,synced_at) VALUES ('org','meeting','event','Meeting','2026-11-14','2026-11-15',NULL,'confirmed',1)");
  const response = await worker.fetch(new Request(`${f.env.APP_ORIGIN}/api/meetings/meeting/settings`, { method: "PUT", headers, body: JSON.stringify({ language: "French" }) }), f.env);
  assert.equal(response.status, 200); assert.equal((await response.json() as any).effectiveSettings.language, "French");
  f.sqlite.exec("UPDATE memberships SET role = 'member'");
  assert.equal((await worker.fetch(new Request(`${f.env.APP_ORIGIN}/api/settings`, { method: "POST", headers, body: JSON.stringify(configuration) }), f.env)).status, 403);
  f.sqlite.close();
});
test("AES-GCM credentials bind provider and organization and never store clear tokens", async () => {
  const f = fixture();
  const tokens = { access_token: "secret", expires_at: 123, scope: "read" };
  const encrypted = await encryptTokens(f.env, "org", "linear", tokens);
  assert.ok(encrypted.startsWith("v1.")); assert.ok(!encrypted.includes("secret"));
  assert.deepEqual(await decryptTokens(f.env, "org", "linear", encrypted), tokens);
  await assert.rejects(decryptTokens(f.env, "other", "linear", encrypted));
  await assert.rejects(decryptTokens(f.env, "org", "google", encrypted));
  await assert.rejects(encryptTokens({ ...f.env, TOKEN_ENCRYPTION_KEY: btoa("short") }, "org", "linear", tokens));
  f.sqlite.close();
});
test("OAuth uses S256, hash-only single-use state, session binding and expiry", async () => {
  const f = fixture(); const headers = await signed(f);
  const start = await worker.fetch(new Request(`${f.env.APP_ORIGIN}/auth/linear/start`, { headers }), f.env);
  const destination = new URL(start.headers.get("location")!);
  assert.equal(destination.origin, "https://linear.app"); assert.equal(destination.searchParams.get("code_challenge_method"), "S256");
  const state = destination.searchParams.get("state")!;
  const row = f.sqlite.prepare("SELECT * FROM oauth_states").get()!;
  assert.equal(row.state_hash, await hash(state)); assert.notEqual(row.verifier, state);
  const callback = new Request(`${f.env.APP_ORIGIN}/auth/linear/callback?state=${state}&code=code`, { headers: { cookie: `__Host-oauth=${state}` } });
  assert.equal((await worker.fetch(callback, f.env)).status, 403);
  assert.equal(f.sqlite.prepare("SELECT count(*) AS count FROM oauth_states").get()!.count, 0);
  assert.equal((await worker.fetch(callback, f.env)).status, 400);
  const auth = { userId: "u", organizationId: "org", role: "owner" as const, tokenHash: await hash("s".repeat(43)), email: "person@example.com", organizationName: "Personal", csrfToken: "csrf" };
  const expired = await startOAuth(new Request(`${f.env.APP_ORIGIN}/auth/linear/start`), f.env, auth, "linear");
  const expiredState = new URL(expired.headers.get("location")!).searchParams.get("state")!;
  f.sqlite.exec("UPDATE oauth_states SET expires_at = 1");
  await assert.rejects(callbackOAuth(new Request(`${f.env.APP_ORIGIN}/auth/linear/callback?state=${expiredState}&code=x`, { headers: { cookie: `__Host-oauth=${expiredState}` } }), f.env, auth, "linear"), /expired/);
  f.sqlite.close();
});
test("refresh claim serializes exchanges and disconnect cannot resurrect tokens", async () => {
  const f = fixture(); await connect(f.env, "linear", 1);
  let release!: () => void; const wait = new Promise<void>(resolve => { release = resolve; }); let called!: () => void; const started = new Promise<void>(resolve => { called = resolve; });
  let calls = 0;
  const restore = mockFetch(async () => { calls++; called(); await wait; return Response.json({ access_token: "rotated", refresh_token: "rotated-refresh", expires_in: 3600, scope: "read issues:create" }); });
  try {
    const first = accessToken(f.env, "org", "linear"); await started;
    await assert.rejects(accessToken(f.env, "org", "linear"), /in progress/);
    f.sqlite.exec("DELETE FROM oauth_connections"); release();
    await assert.rejects(first, /changed during refresh/); assert.equal(calls, 1);
    assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM oauth_connections").get()!.n, 0);
  } finally { restore(); f.sqlite.close(); }
});
test("Calendar paginates primary upcoming events and rejects capped partial results", async () => {
  const f = fixture(); await connect(f.env, "google"); let calls = 0;
  const restore = mockFetch(async input => {
    const url = new URL(String(input)); assert.equal(url.pathname, "/calendar/v3/calendars/primary/events"); assert.equal(url.searchParams.get("singleEvents"), "true");
    calls++; return Response.json({ items: [{ id: `event${calls}`, summary: `Title ${calls}`, start: { dateTime: "2026-11-15T09:00:00Z" }, end: { dateTime: "2026-11-15T10:00:00Z" }, hangoutLink: "https://meet.google.com/abc-defg-hij", status: "confirmed" }], ...(calls === 1 ? { nextPageToken: "next" } : {}) });
  });
  try { assert.deepEqual(await syncCalendar(f.env, "org"), { fetched: 2, saved: 2 }); assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM calendar_events").get()!.n, 2); }
  finally { restore(); }
  let page = 0; const restoreCap = mockFetch(async () => Response.json({ items: [], nextPageToken: String(++page) }));
  try { await assert.rejects(syncCalendar(f.env, "org"), /No partial sync/); assert.equal(page, 10); assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM calendar_events").get()!.n, 2); }
  finally { restoreCap(); f.sqlite.close(); }
});
async function ready(f: ReturnType<typeof fixture>) {
  const team = "12345678-1234-4234-8234-123456789abc";
  await connect(f.env, "linear");
  f.sqlite.prepare("INSERT INTO organization_settings VALUES ('org', ?, ?, ?, ?, NULL)").run(DEFAULT_SETTINGS.model, DEFAULT_SETTINGS.prompt, DEFAULT_SETTINGS.language, JSON.stringify({ teamId: team, projectId: null, assigneeId: null, labelIds: [] }));
  const prefix = "organizations/org/meetings/meeting/generations/1/";
  f.sqlite.prepare("INSERT INTO meeting_heads VALUES ('org','meeting',1,0)").run();
  f.sqlite.prepare("INSERT INTO meeting_jobs (organization_id,meeting_id,generation,state,audio_key,transcript_key,summary_key) VALUES ('org','meeting',1,'ready',?,?,?)").run(`${prefix}audio`, `${prefix}transcript.json`, `${prefix}summary.json`);
  const transcript = { segments: [{ id: "s1", startMs: 0, endMs: 1, text: "Ship the release", speaker: null }] };
  const summary = { overview: "Release", decisions: [], actions: [{ text: "Ship the release", evidence: ["s1"], owner: null, due: null }] };
  f.env.ARTIFACTS = { async get(key) { const bytes = new TextEncoder().encode(JSON.stringify(key.endsWith("transcript.json") ? transcript : summary)); return { size: bytes.length, async arrayBuffer() { return bytes.buffer; } }; } };
  return team;
}
function linearResponder(team: string, write: () => Promise<Response>): typeof fetch {
  return async (_input, init) => {
    const { query } = JSON.parse(String(init?.body));
    if (query.startsWith("mutation")) return write();
    const connection = { nodes: query.includes("teams(") ? [{ id: team, name: "Team" }] : [], pageInfo: { hasNextPage: false, endCursor: null } };
    const field = query.includes("projects(") ? "projects" : query.includes("members(") ? "members" : query.includes("labels(") ? "labels" : "teams";
    return Response.json({ data: field === "teams" ? { teams: connection } : { team: { [field]: connection } } });
  };
}
test("approval atomically deduplicates concurrent writes and returns stored issue", async () => {
  const f = fixture(); const team = await ready(f); let calls = 0;
  const restore = mockFetch(linearResponder(team, async () => { calls++; await new Promise(resolve => setTimeout(resolve, 10)); return Response.json({ data: { issueCreate: { success: true, issue: { id: "issue", url: "https://linear.app/team/issue/ENG-1" } } } }); }));
  try {
    const results = await Promise.all([approveAction(f.env, "org", "meeting", 0, 1), approveAction(f.env, "org", "meeting", 0, 1)]);
    assert.equal(calls, 1); assert.ok(results.some(result => result.status === "succeeded"));
    assert.deepEqual(await approveAction(f.env, "org", "meeting", 0, 1), { status: "succeeded", issueUrl: "https://linear.app/team/issue/ENG-1" }); assert.equal(calls, 1);
  } finally { restore(); f.sqlite.close(); }
});
test("ambiguous issue creation and expired crash lease never automatically retry", async () => {
  const f = fixture(); const team = await ready(f); let calls = 0;
  const restore = mockFetch(linearResponder(team, async () => { calls++; throw new Error("timeout"); }));
  try {
    assert.deepEqual(await approveAction(f.env, "org", "meeting", 0, 1), { status: "unknown" });
    assert.deepEqual(await approveAction(f.env, "org", "meeting", 0, 1), { status: "unknown" }); assert.equal(calls, 1);
    f.sqlite.exec("UPDATE linear_exports SET status = 'pending', lease_until = 1");
    assert.deepEqual(await approveAction(f.env, "org", "meeting", 0, 1), { status: "unknown" }); assert.equal(calls, 1);
  } finally { restore(); f.sqlite.close(); }
});
test("approval retains the verified settings snapshot when settings change during discovery", async () => {
  const f = fixture(); const team = await ready(f);
  const replacement = "22345678-1234-4234-8234-123456789abc";
  let sent: any;
  const responder = linearResponder(team, async () => Response.json({ data: { issueCreate: { success: true, issue: { id: "issue", url: "https://linear.app/team/issue/ENG-2" } } } }));
  const restore = mockFetch(async (input, init) => {
    const body = JSON.parse(String(init?.body));
    if (body.query.includes("teams(")) f.sqlite.prepare("UPDATE organization_settings SET linear_json = ?").run(JSON.stringify({ teamId: replacement, projectId: null, assigneeId: null, labelIds: [] }));
    if (body.query.startsWith("mutation")) sent = body.variables.input;
    return responder(input, init);
  });
  try { assert.equal((await approveAction(f.env, "org", "meeting", 0, 1)).status, "succeeded"); assert.equal(sent.teamId, team); }
  finally { restore(); f.sqlite.close(); }
});
test("Calendar disconnect during provider fetch cannot recreate cached events", async () => {
  const f = fixture(); await connect(f.env, "google");
  const restore = mockFetch(async () => {
    f.sqlite.exec("DELETE FROM oauth_connections WHERE provider = 'google'");
    return Response.json({ items: [{ id: "event", start: { dateTime: "2026-11-15T09:00:00Z" }, end: { dateTime: "2026-11-15T10:00:00Z" } }] });
  });
  try { await assert.rejects(syncCalendar(f.env, "org"), /connection changed/); assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM calendar_events").get()!.n, 0); }
  finally { restore(); f.sqlite.close(); }
});
test("definitive Linear rejection retries only after an explicit privileged request; unknown never retries", async () => {
  const f = fixture(); const team = await ready(f); const headers = await signed(f); let calls = 0;
  const restore = mockFetch(linearResponder(team, async () => {
    calls++;
    return calls === 1 ? new Response("rate limited", { status: 429 }) : Response.json({ data: { issueCreate: { success: true, issue: { id: "issue", url: "https://linear.app/team/issue/ENG-3" } } } });
  }));
  try {
    assert.equal((await approveAction(f.env, "org", "meeting", 0, 1)).status, "failed");
    assert.equal((await approveAction(f.env, "org", "meeting", 0, 1)).status, "failed"); assert.equal(calls, 1);
    f.sqlite.exec("UPDATE memberships SET role = 'member'");
    const request = () => new Request(`${f.env.APP_ORIGIN}/api/meetings/meeting/actions/0/approve`, { method: "POST", headers, body: JSON.stringify({ generation: 1, retryFailed: true }) });
    assert.equal((await worker.fetch(request(), f.env)).status, 403); assert.equal(calls, 1);
    f.sqlite.exec("UPDATE memberships SET role = 'admin'");
    const retried = await worker.fetch(request(), f.env); assert.equal(retried.status, 200); assert.equal((await retried.json() as any).status, "succeeded"); assert.equal(calls, 2);
    f.sqlite.exec("UPDATE linear_exports SET status = 'unknown', issue_url = NULL");
    assert.equal((await approveAction(f.env, "org", "meeting", 0, 1, true)).status, "unknown"); assert.equal(calls, 2);
  } finally { restore(); f.sqlite.close(); }
});
test("stale viewed generation rejects approval before any provider request", async () => {
  const f = fixture(); await ready(f);
  const restore = mockFetch(async () => { assert.fail("stale approval must not call provider"); });
  try { await assert.rejects(approveAction(f.env, "org", "meeting", 0, 2), /generation changed/); }
  finally { restore(); f.sqlite.close(); }
});
test("HTTP 200 GraphQL errors cannot be reported as successful issue creation", async () => {
  const f = fixture(); const team = await ready(f);
  const restore = mockFetch(linearResponder(team, async () => Response.json({ errors: [{ message: "private provider detail" }] })));
  try { assert.deepEqual(await approveAction(f.env, "org", "meeting", 0, 1), { status: "unknown" }); }
  finally { restore(); f.sqlite.close(); }
});
function principal(userId = "u", email = "person@example.com"): AuthSession {
  return { userId, email, organizationId: "org", role: "owner", tokenHash: "", csrfToken: "csrf", organizationName: "Personal" };
}
test("workspace invitations are email-bound, expiring, revocable, single-use and cannot elevate existing membership", async () => {
  const f = fixture();
  f.sqlite.exec("INSERT INTO users VALUES ('target','target-sub','target@example.com',1); INSERT INTO memberships VALUES ('org','target','member')");
  const invitation = await inviteMember(f.env, principal(), "org", { email: "new@example.com", role: "admin" });
  const token = new URL(invitation.inviteUrl).searchParams.get("invite")!;
  assert.equal(invitation.emailSent, false); assert.equal(f.sqlite.prepare("SELECT token_hash FROM workspace_invitations").get()!.token_hash, await hash(token));
  await assert.rejects(acceptInvitation(f.env, principal("target", "target@example.com"), token), /different Google email/);
  f.sqlite.exec("INSERT INTO users VALUES ('new','new-sub','new@example.com',1)");
  const recipient = principal("new", "NEW@example.com");
  const results = await Promise.allSettled([acceptInvitation(f.env, recipient, token), acceptInvitation(f.env, recipient, token)]);
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  assert.equal(f.sqlite.prepare("SELECT role FROM memberships WHERE user_id = 'new'").get()!.role, "admin");
  await assert.rejects(acceptInvitation(f.env, recipient, token), /already used/);
  const expiring = await inviteMember(f.env, principal(), "org", { email: "future@example.com", role: "member" });
  f.sqlite.exec("UPDATE workspace_invitations SET expires_at = 1 WHERE accepted_by IS NULL");
  await assert.rejects(acceptInvitation(f.env, principal("new", "future@example.com"), new URL(expiring.inviteUrl).searchParams.get("invite")), /expired/);
  const lower = await inviteMember(f.env, principal(), "org", { email: "pending@example.com", role: "admin" });
  f.sqlite.exec("INSERT INTO users VALUES ('pending','pending-sub','pending@example.com',1); INSERT INTO memberships VALUES ('org','pending','member')");
  await acceptInvitation(f.env, principal("pending", "pending@example.com"), new URL(lower.inviteUrl).searchParams.get("invite"));
  assert.equal(f.sqlite.prepare("SELECT role FROM memberships WHERE user_id = 'pending'").get()!.role, "member");
  f.sqlite.close();
});
test("workspace switch rotates CSRF and requires membership in target workspace", async () => {
  const f = fixture(); const headers = await signed(f);
  f.sqlite.exec("INSERT INTO organizations VALUES ('shared','Team',NULL); INSERT INTO memberships VALUES ('shared','u','owner'); INSERT INTO organizations VALUES ('private','Private',NULL)");
  assert.equal((await worker.fetch(new Request(`${f.env.APP_ORIGIN}/api/workspaces/private/switch`, { method: "POST", headers }), f.env)).status, 403);
  const response = await worker.fetch(new Request(`${f.env.APP_ORIGIN}/api/workspaces/shared/switch`, { method: "POST", headers }), f.env);
  assert.equal(response.status, 200); const switched = await response.json() as any; assert.notEqual(switched.csrfToken, "csrf");
  assert.equal((await worker.fetch(new Request(`${f.env.APP_ORIGIN}/api/workspaces`, { method: "POST", headers, body: JSON.stringify({ name: "New" }) }), f.env)).status, 403);
  const session = await (await worker.fetch(new Request(`${f.env.APP_ORIGIN}/api/session`, { headers }), f.env)).json() as any;
  assert.equal(session.organization.id, "shared"); assert.equal(session.csrfToken, switched.csrfToken);
  f.sqlite.close();
});
test("concurrent personal-workspace transfers leave exactly one owner and one replacement personal workspace", async () => {
  const f = fixture();
  f.sqlite.exec("INSERT INTO users VALUES ('target','target-sub','target@example.com',1); INSERT INTO users VALUES ('other','other-sub','other@example.com',1); INSERT INTO memberships VALUES ('org','target','member'); INSERT INTO memberships VALUES ('org','other','member')");
  const results = await Promise.allSettled([transferOwnership(f.env, principal(), "org", "target"), transferOwnership(f.env, principal(), "org", "other")]);
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM memberships WHERE organization_id = 'org' AND role = 'owner'").get()!.n, 1);
  assert.equal(f.sqlite.prepare("SELECT role FROM memberships WHERE organization_id = 'org' AND user_id = 'u'").get()!.role, "admin");
  assert.equal(f.sqlite.prepare("SELECT personal_user_id FROM organizations WHERE id = 'org'").get()!.personal_user_id, null);
  const replacement = f.sqlite.prepare("SELECT id FROM organizations WHERE personal_user_id = 'u'").get()!;
  assert.ok(replacement.id); assert.notEqual(replacement.id, "org");
  assert.equal(f.sqlite.prepare("SELECT role FROM memberships WHERE organization_id = ? AND user_id = 'u'").get(replacement.id)!.role, "owner");
  assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM workspace_transfers").get()!.n, 1);
  f.sqlite.close();
});
test("ownership transfer disconnects outgoing grants and prevents future refresh or sync", async () => {
  const f = fixture(); await connect(f.env, "google", 1); await connect(f.env, "linear", 1);
  f.sqlite.exec("INSERT INTO users VALUES ('target','target-sub','target@example.com',1); INSERT INTO memberships VALUES ('org','target','member')");
  await transferOwnership(f.env, principal(), "org", "target");
  assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM oauth_connections WHERE organization_id = 'org'").get()!.n, 0);
  const restore = mockFetch(async () => { assert.fail("transferred workspace must reconnect before contacting providers"); });
  try { await assert.rejects(accessToken(f.env, "org", "linear"), /Connect linear first/); await assert.rejects(syncCalendar(f.env, "org"), /Connect google first/); }
  finally { restore(); f.sqlite.close(); }
});
test("MCP diagnostics cannot update a replacement connection", async () => {
  const f = fixture(); await connect(f.env, "linear"); f.sqlite.exec("UPDATE oauth_connections SET mcp_enabled = 1");
  const restore = mockFetch(async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    if (body.method === "initialize") return Response.json({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "Linear", version: "1" } } });
    if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
    await connect(f.env, "linear");
    f.sqlite.exec("UPDATE oauth_connections SET mcp_enabled = 1");
    return Response.json({ jsonrpc: "2.0", id: body.id, result: { tools: [] } });
  });
  try { await assert.rejects(testMcp(f.env, "org"), /test failed/); assert.equal(f.sqlite.prepare("SELECT mcp_status FROM oauth_connections").get()!.mcp_status, "untested"); }
  finally { restore(); f.sqlite.close(); }
});
test("settings MCP toggle cannot affect a replacement connection", async () => {
  const f = fixture(); await connect(f.env, "linear");
  const original = f.env.JOBS.prepare.bind(f.env.JOBS);
  let changed = false;
  f.env.JOBS.prepare = sql => {
    if (sql.startsWith("UPDATE oauth_connections SET mcp_enabled") && !changed) {
      changed = true;
      f.sqlite.exec("UPDATE oauth_connections SET version = 'replacement', mcp_enabled = 0");
    }
    return original(sql);
  };
  try {
    await assert.rejects(saveSettings(f.env, "org", { ...DEFAULT_SETTINGS, linear: { teamId: null, projectId: null, assigneeId: null, labelIds: [], mcpEnabled: true } }), /connection changed/);
    assert.equal(f.sqlite.prepare("SELECT mcp_enabled FROM oauth_connections").get()!.mcp_enabled, 0);
  } finally { f.sqlite.close(); }
});
test("an omitted Slack channel preserves the stored pin inside the upsert and an explicit null clears it", async () => {
  const f = fixture(); try {
    await saveSettings(f.env, "org", { ...DEFAULT_SETTINGS, linear: { teamId: null, projectId: null, assigneeId: null, labelIds: [] }, slackChannel: "C123" });
    await saveSettings(f.env, "org", { ...DEFAULT_SETTINGS, linear: { teamId: null, projectId: null, assigneeId: null, labelIds: [] } });
    assert.equal((await settings(f.env, "org")).slackChannel, "C123");
    await saveSettings(f.env, "org", { ...DEFAULT_SETTINGS, linear: { teamId: null, projectId: null, assigneeId: null, labelIds: [] }, slackChannel: null });
    assert.equal((await settings(f.env, "org")).slackChannel, null);
  } finally { f.sqlite.close(); }
});
async function connectNotes(env: Env, provider: "google_drive" | "slack") {
  await saveTokens(env, "org", provider, { access_token: "notes-secret", expires_at: Date.now() + 3600_000, scope: provider === "slack" ? "chat:write" : "https://www.googleapis.com/auth/drive.file" }, provider === "slack" ? { teamId: "T123", teamName: "Team" } : {});
}
test("Google Docs export persists document identity before insertion and deduplicates without permission changes", async () => {
  const f = fixture(); await ready(f); await connectNotes(f.env, "google_drive"); const calls: string[] = [];
  const restore = mockFetch(async (input, init) => {
    const url = String(input); calls.push(url); assert.equal(init?.redirect, "manual");
    const body = JSON.parse(String(init?.body));
    if (url === "https://docs.googleapis.com/v1/documents") { assert.deepEqual(Object.keys(body), ["title"]); return Response.json({ documentId: "doc_123" }); }
    assert.equal(url, "https://docs.googleapis.com/v1/documents/doc_123:batchUpdate");
    assert.equal(f.sqlite.prepare("SELECT external_id FROM note_exports").get()!.external_id, "doc_123");
    assert.equal(body.requests[0].insertText.location.index, 1); assert.match(body.requests[0].insertText.text, /Ship the release/);
    return Response.json({ documentId: "doc_123", replies: [{}] });
  });
  try {
    assert.deepEqual(await exportNotes(f.env, principal(), "meeting", 1, "google-doc"), { status: "succeeded", url: "https://docs.google.com/document/d/doc_123/edit" });
    assert.equal((await exportNotes(f.env, principal(), "meeting", 1, "google-doc")).status, "succeeded"); assert.equal(calls.length, 2);
    assert.equal((await noteExportStatuses(f.env, "org", "meeting", 1)).googleDoc!.status, "succeeded");
    assert.ok(calls.every(url => !url.includes("permissions")));
  } finally { restore(); f.sqlite.close(); }
});
test("partial document insertion and replaced connector become unknown without creating duplicates", async () => {
  const f = fixture(); await ready(f); await connectNotes(f.env, "google_drive"); let calls = 0;
  const restore = mockFetch(async input => {
    calls++;
    if (String(input).endsWith(":batchUpdate")) { await connectNotes(f.env, "google_drive"); return Response.json({ documentId: "partial", replies: [{}] }); }
    return Response.json({ documentId: "partial" });
  });
  try {
    assert.deepEqual(await exportNotes(f.env, principal(), "meeting", 1, "google-doc"), { status: "unknown", url: "https://docs.google.com/document/d/partial/edit" });
    assert.equal(f.sqlite.prepare("SELECT status FROM note_exports").get()!.status, "unknown");
    await assert.rejects(exportNotes(f.env, principal(), "meeting", 1, "google-doc"), /previous connector/); assert.equal(calls, 2);
  } finally { restore(); f.sqlite.close(); }
});
test("Slack uses private platform fallback only when Drive is disconnected and validates provider ok", async () => {
  const f = fixture(); await ready(f); await connectNotes(f.env, "slack"); let calls = 0;
  const restore = mockFetch(async (input, init) => {
    calls++; assert.equal(String(input), "https://slack.com/api/chat.postMessage"); assert.equal(init?.redirect, "manual");
    const body = JSON.parse(String(init?.body)); assert.equal(body.channel, "C123"); assert.match(body.text, /https:\/\/app.example.com\/\?meeting=meeting/);
    assert.equal(body.parse, "none"); assert.equal(body.unfurl_links, false); assert.equal(body.unfurl_media, false);
    return Response.json({ ok: false, error: "not_in_channel" });
  });
  try {
    await assert.rejects(exportNotes(f.env, principal(), "meeting", 1, "slack"), /admin must choose the Slack destination/);
    await saveSettings(f.env, "org", { ...DEFAULT_SETTINGS, linear: { teamId: null, projectId: null, assigneeId: null, labelIds: [] }, slackChannel: "C123" });
    await connectNotes(f.env, "google_drive");
    await assert.rejects(exportNotes(f.env, principal(), "meeting", 1, "slack"), /Save this generation/); assert.equal(calls, 0);
    f.sqlite.exec("DELETE FROM oauth_connections WHERE provider = 'google_drive'");
    assert.deepEqual(await exportNotes(f.env, principal(), "meeting", 1, "slack"), { status: "failed", url: "https://app.example.com/?meeting=meeting" });
    assert.equal((await exportNotes(f.env, principal(), "meeting", 1, "slack")).status, "failed"); assert.equal(calls, 1);
  } finally { restore(); f.sqlite.close(); }
});
test("Slack posts the successful document URL and ambiguous posts never retry", async () => {
  const f = fixture(); await ready(f); await connectNotes(f.env, "google_drive"); await connectNotes(f.env, "slack"); let posts = 0;
  const restore = mockFetch(async (input, init) => {
    const url = String(input);
    if (url.endsWith("/v1/documents")) return Response.json({ documentId: "doc" });
    if (url.endsWith(":batchUpdate")) return Response.json({ documentId: "doc", replies: [{}] });
    posts++; const body = JSON.parse(String(init?.body)); assert.match(body.text, /https:\/\/docs.google.com\/document\/d\/doc\/edit/);
    if (body.channel === "C456") throw new Error("timeout");
    return Response.json({ ok: true, channel: "C123", ts: "123.456" });
  });
  try {
    await exportNotes(f.env, principal(), "meeting", 1, "google-doc");
    await saveSettings(f.env, "org", { ...DEFAULT_SETTINGS, linear: { teamId: null, projectId: null, assigneeId: null, labelIds: [] }, slackChannel: "C123" });
    assert.deepEqual(await exportNotes(f.env, principal(), "meeting", 1, "slack"), { status: "succeeded", url: "https://docs.google.com/document/d/doc/edit" });
    await saveSettings(f.env, "org", { ...DEFAULT_SETTINGS, linear: { teamId: null, projectId: null, assigneeId: null, labelIds: [] }, slackChannel: "C456" });
    assert.equal((await exportNotes(f.env, principal(), "meeting", 1, "slack")).status, "unknown");
    assert.equal((await exportNotes(f.env, principal(), "meeting", 1, "slack")).status, "unknown"); assert.equal(posts, 2);
    assert.equal((await noteExportStatuses(f.env, "org", "meeting", 1)).slack[0].channelId, "C123");
  } finally { restore(); f.sqlite.close(); }
});
test("Slack connector OAuth requests only bot chat scope and owner change prevents grant resurrection", async () => {
  const f = fixture(); f.env.SLACK_CLIENT_ID = "client"; f.env.SLACK_CLIENT_SECRET = "secret";
  const auth = principal(); auth.tokenHash = "session-hash";
  const start = await startOAuth(new Request(`${f.env.APP_ORIGIN}/auth/slack/start`), f.env, auth, "slack");
  const target = new URL(start.headers.get("location")!); assert.equal(target.origin + target.pathname, "https://slack.com/oauth/v2/authorize"); assert.equal(target.searchParams.get("scope"), "chat:write"); assert.equal(target.searchParams.has("user_scope"), false);
  const state = target.searchParams.get("state")!;
  const restore = mockFetch(async (input, init) => {
    assert.equal(String(input), "https://slack.com/api/oauth.v2.access"); assert.equal(new Headers(init?.headers).get("authorization"), `Basic ${btoa("client:secret")}`);
    f.sqlite.exec("UPDATE memberships SET role = 'admin' WHERE user_id = 'u'");
    return Response.json({ ok: true, access_token: "bot-secret", scope: "chat:write", team: { id: "T123", name: "Team" } });
  });
  try {
    await assert.rejects(callbackOAuth(new Request(`${f.env.APP_ORIGIN}/auth/slack/callback?state=${state}&code=code`, { headers: { cookie: `__Host-oauth=${state}` } }), f.env, auth, "slack"), /ownership changed/);
    assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM oauth_connections WHERE provider = 'slack'").get()!.n, 0);
  } finally { restore(); f.sqlite.close(); }
});
test("definitive notes failures require explicit privileged retry and preserve unknown or partial writes", async () => {
  const f = fixture(); await ready(f); await connectNotes(f.env, "google_drive"); await connectNotes(f.env, "slack");
  const headers = await signed(f); let creates = 0; let posts = 0;
  const restore = mockFetch(async (input, init) => {
    const url = String(input);
    if (url.endsWith("/v1/documents")) { creates++; return creates === 1 ? new Response(null, { status: 429 }) : Response.json({ documentId: "retry_doc" }); }
    if (url.endsWith(":batchUpdate")) return Response.json({ documentId: "retry_doc", replies: [{}] });
    posts++; const body = JSON.parse(String(init?.body));
    return posts === 1 ? Response.json({ ok: false, error: "rate_limited" }) : Response.json({ ok: true, channel: body.channel, ts: "123.456" });
  });
  try {
    assert.equal((await exportNotes(f.env, principal(), "meeting", 1, "google-doc")).status, "failed");
    assert.equal((await exportNotes(f.env, principal(), "meeting", 1, "google-doc")).status, "failed"); assert.equal(creates, 1);
    const request = () => new Request(`${f.env.APP_ORIGIN}/api/meetings/meeting/export/google-doc`, { method: "POST", headers, body: JSON.stringify({ generation: 1, retryFailed: true }) });
    f.sqlite.exec("UPDATE memberships SET role = 'member'"); assert.equal((await worker.fetch(request(), f.env)).status, 403); assert.equal(creates, 1);
    f.sqlite.exec("UPDATE memberships SET role = 'owner'");
    const response = await worker.fetch(request(), f.env); assert.equal(response.status, 200); assert.equal((await response.json() as any).status, "succeeded"); assert.equal(creates, 2);
    await saveSettings(f.env, "org", { ...DEFAULT_SETTINGS, linear: { teamId: null, projectId: null, assigneeId: null, labelIds: [] }, slackChannel: "C123" });
    assert.equal((await exportNotes(f.env, principal(), "meeting", 1, "slack")).status, "failed");
    assert.equal((await exportNotes(f.env, principal(), "meeting", 1, "slack")).status, "failed"); assert.equal(posts, 1);
    assert.equal((await exportNotes(f.env, principal(), "meeting", 1, "slack", true)).status, "succeeded"); assert.equal(posts, 2);
    f.sqlite.exec("UPDATE note_exports SET status = 'unknown' WHERE kind = 'google-doc'");
    assert.equal((await exportNotes(f.env, principal(), "meeting", 1, "google-doc", true)).status, "unknown"); assert.equal(creates, 2);
    f.sqlite.exec("UPDATE note_exports SET status = 'failed' WHERE kind = 'google-doc'");
    assert.equal((await exportNotes(f.env, principal(), "meeting", 1, "google-doc", true)).status, "failed"); assert.equal(creates, 2);
  } finally { restore(); f.sqlite.close(); }
});
test("Drive OAuth is separate from login and requests only file-scoped incremental access", async () => {
  const f = fixture(); const auth = principal();
  const response = await startOAuth(new Request(`${f.env.APP_ORIGIN}/auth/google_drive/start`), f.env, auth, "google_drive");
  const url = new URL(response.headers.get("location")!);
  assert.equal(url.searchParams.get("scope"), "openid email https://www.googleapis.com/auth/drive.file");
  assert.equal(url.searchParams.get("include_granted_scopes"), "true");
  assert.equal(url.searchParams.get("redirect_uri"), `${f.env.APP_ORIGIN}/auth/google_drive/callback`);
  await assert.rejects(startOAuth(new Request(`${f.env.APP_ORIGIN}/auth/slack/start`), f.env, null, "slack"));
  f.sqlite.close();
});
test("MCP test negotiates initialization then lists tools only at fixed readonly endpoint", async () => {
  const f = fixture(); await connect(f.env, "linear"); f.sqlite.exec("UPDATE oauth_connections SET mcp_enabled = 1"); const methods: string[] = [];
  const restore = mockFetch(async (input, init) => {
    assert.equal(String(input), "https://mcp.linear.app/mcp/readonly");
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer access-secret");
    const body = JSON.parse(String(init?.body)); methods.push(body.method);
    if (body.method === "initialize") return Response.json({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "Linear", version: "1" } } }, { headers: { "mcp-session-id": "session" } });
    assert.equal(new Headers(init?.headers).get("mcp-protocol-version"), "2025-03-26");
    if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
    return Response.json({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "list_issues", inputSchema: { type: "object" } }] } });
  });
  try { assert.deepEqual(await testMcp(f.env, "org"), { connected: true, tools: ["list_issues"] }); assert.deepEqual(methods, ["initialize", "notifications/initialized", "tools/list"]); }
  finally { restore(); f.sqlite.close(); }
});
