export interface CaptureEvent { id: string; meetUrl: string | null; status: string; startTime: string; endTime: string; botInvited: boolean }
export interface CapturePolicy { enabled: boolean; botEmail: string; consentAcknowledged: boolean }
export function captureEligibility(event: CaptureEvent, policy: CapturePolicy, now: number): { eligible: boolean; reason: string | null } {
  let reason: string | null = null;
  if (policy.enabled !== true) reason = "Workspace capture is disabled";
  else if (policy.consentAcknowledged !== true) reason = "Recording consent must be acknowledged";
  else if (typeof policy.botEmail !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(policy.botEmail)) reason = "Configure a valid bot email";
  else if (event.botInvited !== true) reason = "Invite the configured bot to the Calendar event";
  else if (event.status !== "confirmed") reason = "Calendar event is not confirmed";
  else if (!event.meetUrl || !/^https:\/\/meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}$/.test(event.meetUrl)) reason = "A valid Google Meet link is required";
  else {
    const start = Date.parse(event.startTime), end = Date.parse(event.endTime);
    if (!Number.isFinite(now) || !Number.isFinite(start) || !Number.isFinite(end) || end <= start) reason = "Invalid event timing";
    else if (end <= now) reason = "Calendar event has ended";
  }
  return { eligible: reason === null, reason };
}
export function captureScheduleKey(organizationId: string, meetingId: string, revision: number): string {
  if (![organizationId, meetingId].every(id => typeof id === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id)) || !Number.isSafeInteger(revision) || revision <= 0) throw new Error("Invalid capture schedule identity");
  return JSON.stringify([organizationId, meetingId, revision]);
}
