import assert from "node:assert/strict";
import test from "node:test";
import {
  chooseNotesLink, notesExportKey, requireExportApproval, slackLinkMessage,
} from "../src/sharing-policy.ts";
import type { Session } from "../src/security.ts";

const documentUrl = "https://docs.google.com/document/d/doc_123-ABC/edit";
const linkInput = { driveConnected: true, documentUrl, platformOrigin: "https://app.example", meetingId: "meeting1" };

test("connected Drive selects the exported Google document without adding sharing permissions", () => {
  assert.deepEqual(chooseNotesLink(linkInput), { url: documentUrl, kind: "document" });
});

test("disconnected Drive always uses the platform meeting link even when an old document exists", () => {
  for (const oldDocument of [null, documentUrl, "https://untrusted.example/private"]) {
    assert.deepEqual(chooseNotesLink({ ...linkInput, driveConnected: false, documentUrl: oldDocument }), {
      url: "https://app.example/?meeting=meeting1", kind: "platform",
    });
  }
});

test("connected Drive requires an exported document and rejects noncanonical or untrusted document URLs", () => {
  for (const invalid of [
    null, "", "https://untrusted.example/document/d/doc123/edit",
    "http://docs.google.com/document/d/doc123/edit",
    "https://docs.google.com.evil.example/document/d/doc123/edit",
    "https://person:secret@docs.google.com/document/d/doc123/edit",
    "https://docs.google.com/document/d/doc123/view",
    "https://docs.google.com/document/d//edit",
    "https://docs.google.com/document/d/doc123/edit?sharing=public",
    "https://docs.google.com/document/d/doc123/edit#heading",
  ]) assert.throws(() => chooseNotesLink({ ...linkInput, documentUrl: invalid }));
});

test("platform meeting links reject non-HTTPS origins, credentials, paths, queries, and unsafe meeting IDs", () => {
  for (const platformOrigin of [
    "http://app.example", "https://person:secret@app.example", "https://app.example/path",
    "https://app.example?meeting=other", "https://app.example#other", "not a URL",
  ]) assert.throws(() => chooseNotesLink({ ...linkInput, driveConnected: false, platformOrigin }));
  for (const meetingId of ["", "../meeting", "a/b", "a?b", "a#b", "a\nb", " a", "a".repeat(129)]) {
    assert.throws(() => chooseNotesLink({ ...linkInput, driveConnected: false, meetingId }));
  }
});

test("export keys are stable and scoped to workspace, meeting, generation, kind, and explicit destination", () => {
  const key = notesExportKey("org1", "meeting1", 1, "google-doc", "drive");
  assert.equal(typeof key, "string");
  assert.ok(key.length > 0);
  assert.equal(notesExportKey("org1", "meeting1", 1, "google-doc", "drive"), key);
  const keys = [key, notesExportKey("org2", "meeting1", 1, "google-doc", "drive"),
    notesExportKey("org1", "meeting2", 1, "google-doc", "drive"),
    notesExportKey("org1", "meeting1", 2, "google-doc", "drive"),
    notesExportKey("org1", "meeting1", 1, "slack", "drive"),
    notesExportKey("org1", "meeting1", 1, "google-doc", "folder2"),
    notesExportKey("org1", "meeting1", 1, "slack", "C123"),
    notesExportKey("org1-meeting1", "meeting2", 1, "google-doc", "drive"),
    notesExportKey("org1", "meeting1-meeting2", 1, "google-doc", "drive")];
  assert.equal(new Set(keys).size, keys.length);
  for (const invalid of ["", "../org", "a/b", "a?b", "a#b", "a\nb", " a", "a".repeat(129)]) {
    assert.throws(() => notesExportKey(invalid, "meeting1", 1, "google-doc", "drive"));
    assert.throws(() => notesExportKey("org1", invalid, 1, "google-doc", "drive"));
    assert.throws(() => notesExportKey("org1", "meeting1", 1, "slack", invalid));
  }
  for (const generation of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => notesExportKey("org1", "meeting1", generation, "slack", "C123"));
  }
  assert.throws(() => notesExportKey("org1", "meeting1", 1, "email" as "slack", "C123"));
});

test("Slack notes messages preserve the selected link and render title markup and mentions literally", () => {
  const title = "Review & <draft> <!here> <!channel> <@U123>";
  for (const url of [documentUrl, "https://app.example/?meeting=meeting1"]) {
    const message = slackLinkMessage(title, url);
    assert.equal(typeof message, "string");
    assert.ok(message.includes("Review &amp; &lt;draft&gt; &lt;!here&gt; &lt;!channel&gt; &lt;@U123&gt;"));
    assert.ok(message.includes(url));
    assert.doesNotMatch(message, /<!here>|<!channel>|<@U123>|<draft>/);
  }
});

test("Slack notes messages reject unsafe URLs rather than allowing link or mention injection", () => {
  for (const url of [
    "http://app.example/?meeting=meeting1", "javascript:alert(1)",
    "https://person:secret@app.example/", "https://app.example/|injected",
    "https://app.example/<@U123>", "https://app.example/> <!here>",
    "https://app.example/\n<!channel>", "https://app.example/\rhidden",
  ]) assert.throws(() => slackLinkMessage("Meeting notes", url));
});

test("exports require same-workspace membership, explicit approval, and the current positive generation", () => {
  for (const role of ["owner", "admin", "member"] as const) {
    const session: Session = { userId: "user1", organizationId: "org1", role };
    assert.doesNotThrow(() => requireExportApproval(session, "org1", 1, 1, true), role);
    assert.throws(() => requireExportApproval(session, "org2", 1, 1, true), role);
    assert.throws(() => requireExportApproval(session, "org1", 1, 1, false), role);
    assert.throws(() => requireExportApproval(session, "org1", 1, 2, true), role);
    assert.throws(() => requireExportApproval(session, "org1", 2, 1, true), role);
    assert.throws(() => requireExportApproval(session, "org1", 1, 1, 1 as unknown as boolean), role);
    for (const generation of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      assert.throws(() => requireExportApproval(session, "org1", generation, generation, true));
    }
  }
  assert.throws(() => requireExportApproval(null, "org1", 1, 1, true));
});
