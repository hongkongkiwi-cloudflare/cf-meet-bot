import assert from "node:assert/strict";
import test from "node:test";
import { normalizeCalendarEvent, rsvpDecision, buildSelfRsvpPatch } from "../src/calendar-lifecycle-policy.ts";

type NormalizedEvent = ReturnType<typeof normalizeCalendarEvent>;
const now = Date.parse("2031-01-15T12:00:00.000Z");
const meetUrl = "https://meet.google.com/abc-defg-hij";
const policy = { enabled: true, writeScopeGranted: true };
const rawEvent = {
  id: "event-1", status: "confirmed", etag: '"revision-1"',
  start: { dateTime: "2031-01-15T04:30:00-08:00" },
  end: { dateTime: "2031-01-15T05:30:00-08:00" },
  hangoutLink: meetUrl,
  attendees: [
    { email: "other@example.com", responseStatus: "accepted" },
    { email: "self@example.com", self: true, responseStatus: "needsAction" },
  ],
};
const event: NormalizedEvent = {
  googleId: "event-1", occurrenceKey: "event-1", status: "confirmed",
  startTime: "2031-01-15T12:30:00.000Z", endTime: "2031-01-15T13:30:00.000Z",
  meetUrl, joinable: true,
  selfAttendee: { email: "self@example.com", responseStatus: "needsAction" },
  etag: '"revision-1"',
};

test("cancelled events accept an ID alone before validating active-event times", () => {
  assert.deepEqual(normalizeCalendarEvent({ id: "deleted-event", status: "cancelled" }), {
    googleId: "deleted-event", occurrenceKey: "deleted-event", status: "cancelled",
    startTime: null, endTime: null, meetUrl: null, joinable: false, selfAttendee: null, etag: null,
  });
  const cancelled = normalizeCalendarEvent({
    id: "deleted-event", status: "cancelled",
    start: { dateTime: "not-a-date" }, end: { dateTime: "not-a-date" },
  });
  assert.equal(cancelled.googleId, "deleted-event");
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.joinable, false);
});

test("timed events normalize offsets to UTC and retain only the explicit self invitation", () => {
  assert.deepEqual(normalizeCalendarEvent(rawEvent), event);
  const tentative = normalizeCalendarEvent({ ...rawEvent, status: "tentative" });
  assert.equal(tentative.status, "tentative");
  assert.equal(tentative.joinable, true);
  const withoutSelf = normalizeCalendarEvent({
    ...rawEvent, attendees: [{ email: "other@example.com", responseStatus: "needsAction" }],
  });
  assert.equal(withoutSelf.selfAttendee, null);
});

test("recurring occurrence identity uses the series and original time, not its rescheduled start or provider ID", () => {
  const recurring = {
    ...rawEvent, recurringEventId: "series-1",
    originalStartTime: { dateTime: "2031-01-15T12:30:00Z" },
  };
  const original = normalizeCalendarEvent(recurring);
  const moved = normalizeCalendarEvent({
    ...recurring, id: "replacement-provider-id",
    start: { dateTime: "2031-01-16T14:00:00Z" }, end: { dateTime: "2031-01-16T15:00:00Z" },
  });
  assert.equal(moved.googleId, "replacement-provider-id");
  assert.equal(moved.startTime, "2031-01-16T14:00:00.000Z");
  assert.ok(original.occurrenceKey.length > 0);
  assert.equal(moved.occurrenceKey, original.occurrenceKey);
  assert.notEqual(normalizeCalendarEvent({ ...recurring, recurringEventId: "series-2" }).occurrenceKey, original.occurrenceKey);
  assert.notEqual(normalizeCalendarEvent({
    ...recurring, originalStartTime: { dateTime: "2031-01-22T12:30:00Z" },
  }).occurrenceKey, original.occurrenceKey);
  assert.equal(normalizeCalendarEvent(rawEvent).occurrenceKey, rawEvent.id);
});

test("all-day events preserve date-only boundaries without becoming joinable", () => {
  const allDay = normalizeCalendarEvent({
    ...rawEvent, start: { date: "2031-01-16" }, end: { date: "2031-01-17" },
  });
  assert.equal(allDay.startTime, "2031-01-16");
  assert.equal(allDay.endTime, "2031-01-17");
  assert.equal(allDay.joinable, false);
});

test("active events reject malformed identity or invalid timing instead of producing a joinable event", () => {
  for (const invalid of [
    null, [], { ...rawEvent, id: "" }, { ...rawEvent, id: undefined },
    { ...rawEvent, start: undefined }, { ...rawEvent, end: undefined },
    { ...rawEvent, start: { dateTime: "not-a-date" } },
    { ...rawEvent, end: { dateTime: "not-a-date" } },
    { ...rawEvent, end: rawEvent.start },
    { ...rawEvent, end: { dateTime: "2031-01-15T12:00:00Z" } },
  ]) assert.throws(() => normalizeCalendarEvent(invalid), JSON.stringify(invalid));
});

test("only supported canonical Meet links make a timed event joinable", () => {
  const conference = normalizeCalendarEvent({
    ...rawEvent, hangoutLink: undefined,
    conferenceData: { entryPoints: [{ entryPointType: "video", uri: meetUrl }] },
  });
  assert.equal(conference.meetUrl, meetUrl);
  assert.equal(conference.joinable, true);
  for (const hangoutLink of [
    undefined, "https://video.example/abc-defg-hij", "http://meet.google.com/abc-defg-hij",
    "https://meet.google.com.untrusted.example/abc-defg-hij",
    "https://user:password@meet.google.com/abc-defg-hij",
    "https://meet.google.com:8443/abc-defg-hij", "https://meet.google.com/not-a-meeting",
    "https://meet.google.com/abc-defg-hij/extra",
  ]) {
    const value = normalizeCalendarEvent({ ...rawEvent, hangoutLink });
    assert.equal(value.meetUrl, null, String(hangoutLink));
    assert.equal(value.joinable, false, String(hangoutLink));
  }
});

test("a future self invitation can be accepted without a Meet link for needsAction or tentative responses", () => {
  for (const responseStatus of ["needsAction", "tentative"]) {
    const invitation = normalizeCalendarEvent({
      ...rawEvent, hangoutLink: undefined,
      attendees: [{ email: "self@example.com", self: true, responseStatus }],
    });
    assert.equal(invitation.meetUrl, null);
    assert.equal(invitation.joinable, false);
    assert.equal(rsvpDecision(invitation, policy, now), "accept", responseStatus);
  }
});

test("RSVP skips ineligible events and requests reconnection only for an otherwise eligible invitation", () => {
  assert.equal(rsvpDecision(event, policy, now), "accept");
  assert.equal(rsvpDecision(event, { ...policy, writeScopeGranted: false }, now), "reconnect");
  for (const writeScopeGranted of [true, false]) {
    const currentPolicy = { ...policy, writeScopeGranted };
    assert.equal(rsvpDecision(event, { ...currentPolicy, enabled: false }, now), "skip");
    for (const ineligible of [
      { ...event, status: "cancelled" as const },
      { ...event, selfAttendee: null },
      { ...event, selfAttendee: { email: "self@example.com", responseStatus: "accepted" } },
      { ...event, selfAttendee: { email: "self@example.com", responseStatus: "declined" } },
      { ...event, etag: null },
      { ...event, endTime: "2031-01-15T12:00:00.000Z" },
      { ...event, endTime: "2031-01-15T11:59:59.999Z" },
    ]) assert.equal(rsvpDecision(ineligible, currentPolicy, now), "skip", JSON.stringify(ineligible));
  }
});

test("self RSVP patches contain no other attendees and reject cancelled, absent-self, unversioned or declined events", () => {
  for (const responseStatus of ["needsAction", "tentative"]) {
    assert.deepEqual(buildSelfRsvpPatch({ ...event, selfAttendee: { email: "self@example.com", responseStatus } }), {
      attendeesOmitted: true, attendees: [{ email: "self@example.com", responseStatus: "accepted" }],
    });
  }
  for (const invalid of [
    { ...event, status: "cancelled" as const },
    { ...event, selfAttendee: null },
    { ...event, etag: null },
    { ...event, selfAttendee: { email: "self@example.com", responseStatus: "declined" } },
  ]) assert.throws(() => buildSelfRsvpPatch(invalid), JSON.stringify(invalid));
});
