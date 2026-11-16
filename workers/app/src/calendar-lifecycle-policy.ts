export interface NormalizedCalendarEvent {
  googleId: string;
  occurrenceKey: string;
  status: "confirmed" | "tentative" | "cancelled";
  startTime: string | null;
  endTime: string | null;
  meetUrl: string | null;
  joinable: boolean;
  selfAttendee: { email: string; responseStatus: string } | null;
  etag: string | null;
}
export interface RsvpPolicy { enabled: boolean; writeScopeGranted: boolean }

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid calendar event");
  return value as Record<string, unknown>;
}
export function validGoogleEventId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 1024 && !/[\u0000-\u0020\u007f]/.test(value);
}
function boundary(value: unknown): { value: string; timed: boolean } {
  const v = record(value);
  if (typeof v.dateTime === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(v.dateTime) && Number.isFinite(Date.parse(v.dateTime))) {
    return { value: new Date(v.dateTime).toISOString(), timed: true };
  }
  if (typeof v.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v.date) && Number.isFinite(Date.parse(v.date)) && new Date(v.date).toISOString().slice(0, 10) === v.date) {
    return { value: v.date, timed: false };
  }
  throw new Error("Invalid calendar event timing");
}
function meetLink(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    if (url.protocol === "https:" && url.hostname === "meet.google.com" && !url.port && !url.username && !url.password && /^\/[a-z]{3}-[a-z]{4}-[a-z]{3}$/.test(url.pathname)) return `${url.origin}${url.pathname}`;
  } catch { /* Unsupported conference links are not joinable. */ }
  return null;
}
export function normalizeCalendarEvent(value: unknown): NormalizedCalendarEvent {
  const v = record(value);
  if (!validGoogleEventId(v.id)) throw new Error("Invalid calendar event identity");
  const status = v.status ?? "confirmed";
  if (status !== "confirmed" && status !== "tentative" && status !== "cancelled") throw new Error("Invalid calendar event status");
  let occurrenceKey = v.id;
  if (validGoogleEventId(v.recurringEventId) && v.originalStartTime) {
    try { occurrenceKey = JSON.stringify([v.recurringEventId, boundary(v.originalStartTime).value]); }
    catch { if (status !== "cancelled") throw new Error("Invalid calendar recurrence identity"); }
  }
  const etag = typeof v.etag === "string" && v.etag.length > 0 && v.etag.length <= 1024 && !/[\r\n]/.test(v.etag) ? v.etag : null;
  if (status === "cancelled") return { googleId: v.id, occurrenceKey, status, startTime: null, endTime: null, meetUrl: null, joinable: false, selfAttendee: null, etag };
  const start = boundary(v.start), end = boundary(v.end);
  if (start.timed !== end.timed || Date.parse(end.value) <= Date.parse(start.value)) throw new Error("Invalid calendar event timing");
  let meetUrl = meetLink(v.hangoutLink);
  if (!meetUrl && v.conferenceData && typeof v.conferenceData === "object") {
    const entries = (v.conferenceData as Record<string, unknown>).entryPoints;
    if (Array.isArray(entries)) for (const entry of entries) {
      if (entry && typeof entry === "object" && entry.entryPointType === "video") meetUrl ??= meetLink(entry.uri);
    }
  }
  const selves = Array.isArray(v.attendees) ? v.attendees.filter(a => a && typeof a === "object" && a.self === true) : [];
  const self = selves.length === 1 && v.attendeesOmitted !== true ? selves[0] : null;
  const selfAttendee = self && typeof self.email === "string" && self.email.length <= 320 && /^[^\s@]+@[^\s@]+$/.test(self.email) && typeof self.responseStatus === "string" ? { email: self.email, responseStatus: self.responseStatus } : null;
  return { googleId: v.id, occurrenceKey, status, startTime: start.value, endTime: end.value, meetUrl,
    joinable: start.timed && meetUrl !== null && selfAttendee?.responseStatus !== "declined", selfAttendee, etag };
}
export function rsvpDecision(event: NormalizedCalendarEvent, policy: RsvpPolicy, now: number): "accept" | "skip" | "reconnect" {
  if (policy.enabled !== true || event.status === "cancelled" || !event.etag || !event.selfAttendee ||
    !["needsAction", "tentative"].includes(event.selfAttendee.responseStatus) || !event.endTime || !Number.isFinite(now) || !(Date.parse(event.endTime) > now)) return "skip";
  return policy.writeScopeGranted === true ? "accept" : "reconnect";
}
export function buildSelfRsvpPatch(event: NormalizedCalendarEvent): { attendeesOmitted: true; attendees: [{ email: string; responseStatus: "accepted" }] } {
  if (event.status === "cancelled" || !event.etag || !event.selfAttendee || !["needsAction", "tentative"].includes(event.selfAttendee.responseStatus)) throw new Error("Event is not eligible for RSVP");
  return { attendeesOmitted: true, attendees: [{ email: event.selfAttendee.email, responseStatus: "accepted" }] };
}
