import type { MeetingJob, Summary, Transcript } from "./contracts.ts";

export function validateJob(job: MeetingJob): void {
  const id = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
  if (!job || typeof job.organizationId !== "string" || typeof job.meetingId !== "string" ||
      !id.test(job.organizationId) || !id.test(job.meetingId) ||
      !Number.isSafeInteger(job.generation) || job.generation < 1) {
    throw new Error("Invalid meeting job");
  }
}

export function objectPrefix(job: MeetingJob): string {
  validateJob(job);
  return `organizations/${job.organizationId}/meetings/${job.meetingId}/generations/${job.generation}/`;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function exactKeys(value: Record<string, unknown>, keys: string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

export function validateTranscript(value: unknown): asserts value is Transcript {
  if (!record(value) || !Array.isArray(value.segments) || value.segments.length === 0) {
    throw new Error("Invalid transcript");
  }
  const ids = new Set<string>();
  for (const segment of value.segments) {
    if (!record(segment) || !nonempty(segment.id) || ids.has(segment.id) ||
        typeof segment.startMs !== "number" || !Number.isFinite(segment.startMs) || segment.startMs < 0 ||
        typeof segment.endMs !== "number" || !Number.isFinite(segment.endMs) || segment.endMs < segment.startMs ||
        !nonempty(segment.text) || !(segment.speaker === null || nonempty(segment.speaker))) {
      throw new Error("Invalid transcript segment");
    }
    ids.add(segment.id);
  }
}

export function validateSummary(value: unknown, transcript: Transcript): asserts value is Summary {
  const ids = new Set(transcript.segments.map(segment => segment.id));
  const evidence = (v: unknown): boolean => Array.isArray(v) && v.length > 0 &&
    v.every(id => nonempty(id) && ids.has(id));
  if (!record(value) || !exactKeys(value, ["overview", "decisions", "actions"]) ||
      !nonempty(value.overview) || !Array.isArray(value.decisions) || !Array.isArray(value.actions) ||
      !value.decisions.every(item => record(item) && exactKeys(item, ["text", "evidence"]) &&
        nonempty(item.text) && evidence(item.evidence)) ||
      !value.actions.every(item => record(item) && exactKeys(item, ["text", "evidence", "owner", "due"]) &&
        nonempty(item.text) && evidence(item.evidence) &&
        (item.owner === null || nonempty(item.owner)) && (item.due === null || nonempty(item.due)))) {
    throw new Error("Invalid grounded summary");
  }
}
