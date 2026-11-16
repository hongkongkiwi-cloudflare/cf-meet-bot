import assert from "node:assert/strict";
import test from "node:test";
import { captureEligibility, captureScheduleKey } from "../src/capture-policy.ts";
import type { CaptureEvent, CapturePolicy } from "../src/capture-policy.ts";

const now = Date.parse("2026-11-15T12:00:00Z");
const event: CaptureEvent = {
  id: "meeting1", meetUrl: "https://meet.google.com/abc-defg-hij", status: "confirmed",
  startTime: "2026-11-15T12:30:00Z", endTime: "2026-11-15T13:30:00Z", botInvited: true,
};
const policy: CapturePolicy = {
  enabled: true, botEmail: "meeting-bot@example.com", consentAcknowledged: true,
};

function assertFailsClosed(action: () => ReturnType<typeof captureEligibility>) {
  let result: ReturnType<typeof captureEligibility>;
  try { result = action(); } catch { return; }
  assert.equal(result.eligible, false);
}

test("invited meetings with capture and consent enabled are eligible before or during their scheduled time", () => {
  for (const startTime of [event.startTime, "2026-11-15T12:00:00Z", "2026-11-15T11:30:00Z"]) {
    assert.deepEqual(captureEligibility({ ...event, startTime }, policy, now), { eligible: true, reason: null });
  }
});

test("disabled capture rejects an otherwise eligible meeting", () => {
  assertFailsClosed(() => captureEligibility(event, { ...policy, enabled: false }, now));
});

test("capture without acknowledged consent rejects an otherwise eligible meeting", () => {
  assertFailsClosed(() => captureEligibility(event, { ...policy, consentAcknowledged: false }, now));
});

test("capture rejects a meeting without an explicit bot invitation", () => {
  assertFailsClosed(() => captureEligibility({ ...event, botInvited: false }, policy, now));
});

test("cancelled and ended meetings are ineligible including the exact end boundary", () => {
  assertFailsClosed(() => captureEligibility({ ...event, status: "cancelled" }, policy, now));
  for (const endTime of ["2026-11-15T11:59:59Z", "2026-11-15T12:00:00Z"]) {
    assertFailsClosed(() => captureEligibility({ ...event, startTime: "2026-11-15T11:00:00Z", endTime }, policy, now));
  }
});

test("invalid timing, unsafe Meet URLs, and malformed bot emails fail closed", () => {
  for (const invalid of [
    { ...event, startTime: "not a timestamp" },
    { ...event, endTime: event.startTime },
    { ...event, endTime: "2026-11-15T12:15:00Z" },
  ]) assertFailsClosed(() => captureEligibility(invalid, policy, now));
  assertFailsClosed(() => captureEligibility(event, policy, NaN));
  for (const meetUrl of [
    null, "http://meet.google.com/abc-defg-hij",
    "https://meet.google.com.evil.example/abc-defg-hij",
    "https://user:password@meet.google.com/abc-defg-hij",
  ]) assertFailsClosed(() => captureEligibility({ ...event, meetUrl }, policy, now));
  for (const botEmail of ["", "bot@@example.com"]) {
    assertFailsClosed(() => captureEligibility(event, { ...policy, botEmail }, now));
  }
});

test("capture schedule keys are stable and scoped to organization, meeting, and revision", () => {
  const key = captureScheduleKey("org1", "meeting1", 1);
  assert.equal(typeof key, "string");
  assert.ok(key.length > 0);
  assert.equal(captureScheduleKey("org1", "meeting1", 1), key);
  const keys = [key, captureScheduleKey("org2", "meeting1", 1),
    captureScheduleKey("org1", "meeting2", 1), captureScheduleKey("org1", "meeting1", 2),
    captureScheduleKey("org1-meeting1", "meeting2", 1), captureScheduleKey("org1", "meeting1-meeting2", 1)];
  assert.equal(new Set(keys).size, keys.length);
});

test("capture schedule keys reject unsafe IDs and nonpositive or unsafe revisions", () => {
  for (const invalid of ["", "../other", "a/b"]) {
    assert.throws(() => captureScheduleKey(invalid, "meeting1", 1));
    assert.throws(() => captureScheduleKey("org1", invalid, 1));
  }
  for (const revision of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => captureScheduleKey("org1", "meeting1", revision));
  }
});
