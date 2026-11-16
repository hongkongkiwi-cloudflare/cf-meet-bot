import type { Summary, Transcript, TranscriptSegment } from "./contracts.ts";
import { validateSummary, validateTranscript } from "./validation.ts";

export const MAX_SECTION_BYTES = 8000;

export async function summarizeLongTranscript(
  transcript: Transcript,
  summarizeSection: (section: Transcript) => Promise<string>,
  sectionBytes = MAX_SECTION_BYTES,
): Promise<string> {
  validateTranscript(transcript);
  if (!Number.isSafeInteger(sectionBytes) || sectionBytes < 256 || sectionBytes > MAX_SECTION_BYTES) throw new Error("Invalid summary section budget");
  const encoder = new TextEncoder();
  const sections: Transcript[] = [];
  let segments: TranscriptSegment[] = [];
  for (const segment of transcript.segments) {
    const candidate = { segments: [...segments, segment] };
    if (encoder.encode(JSON.stringify(candidate)).byteLength <= sectionBytes) {
      segments.push(segment);
      continue;
    }
    if (encoder.encode(JSON.stringify({ segments: [segment] })).byteLength > sectionBytes) {
      throw new Error("Transcript segment exceeds summary context budget limit");
    }
    sections.push({ segments });
    segments = [segment];
  }
  if (segments.length) sections.push({ segments });
  const overviews: string[] = [];
  const decisions = new Map<string, Summary["decisions"][number]>();
  const actions = new Map<string, Summary["actions"][number]>();
  for (const section of sections) {
    const safeSection = structuredClone(section);
    const result: unknown = JSON.parse(await summarizeSection(safeSection));
    validateSummary(result, section);
    overviews.push(result.overview);
    for (const decision of result.decisions) {
      const existing = decisions.get(decision.text);
      if (existing) existing.evidence = [...new Set([...existing.evidence, ...decision.evidence])];
      else decisions.set(decision.text, structuredClone(decision));
    }
    for (const action of result.actions) {
      const key = JSON.stringify([action.text, action.owner, action.due]);
      const existing = actions.get(key);
      if (existing) existing.evidence = [...new Set([...existing.evidence, ...action.evidence])];
      else actions.set(key, structuredClone(action));
    }
  }
  const summary: Summary = { overview: overviews.join("\n\n"), decisions: [...decisions.values()], actions: [...actions.values()] };
  validateSummary(summary, transcript);
  return JSON.stringify(summary);
}
