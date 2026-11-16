export interface AssistantIdentity {
  organizationId: string;
  meetingId: string;
  runId: string;
  policyVersion: number;
}
export interface AssistantEvent {
  id: string;
  text: string;
  kind: "question" | "mention" | "message" | "speech";
  authorId: string;
  fromBot: boolean;
}
export interface AssistantTool { name: string; effect: "read" | "write" }
export interface AssistantToolCall { name: string; arguments: Record<string, unknown> }
export interface AssistantPolicy {
  policyVersion: number;
  notesEnabled: boolean;
  liveEnabled: boolean;
  livePrompt: string;
  audience: "private" | "meeting";
  workspaceTools: AssistantTool[];
  meetingToolNames: string[];
  // Missing permission never authorizes disclosure of tool data to the meeting.
  toolDataAudience?: "private" | "meeting";
}
export interface AssistantAnswer { text: string; tools?: AssistantToolCall[] }
export interface AssistantToolResult extends AssistantToolCall { result: unknown }
export interface AssistantAnswerRequest {
  identity: AssistantIdentity;
  event: AssistantEvent;
  prompt: string;
  tools: AssistantTool[];
  toolResults?: AssistantToolResult[];
}
export interface AssistantResult { status: "ignored" | "replied" | "blocked" | "failed" }
export interface AssistantCompletion extends AssistantResult { identity: AssistantIdentity; eventId: string }
export interface AssistantReply {
  identity: AssistantIdentity;
  eventId: string;
  authorId: string;
  audience: "private" | "meeting";
  text: string;
}
export interface AssistantDependencies {
  policy: {
    load(identity: AssistantIdentity): Promise<AssistantPolicy | null>;
    isCurrent(identity: AssistantIdentity): Promise<boolean>;
  };
  events: {
    // Claim atomically; a consumed event cannot retry even after ambiguous provider failure.
    claim(identity: AssistantIdentity, eventId: string): Promise<boolean>;
    complete(completion: AssistantCompletion): Promise<void>;
  };
  model: { answer(request: AssistantAnswerRequest): Promise<AssistantAnswer> };
  tools: { invoke(identity: AssistantIdentity, call: AssistantToolCall): Promise<unknown> };
  approvals: { isApproved(identity: AssistantIdentity, eventId: string, call: AssistantToolCall): Promise<boolean> };
  chat: { reply(reply: AssistantReply): Promise<void> };
}

const idPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const encoder = new TextEncoder();

function boundedJson(value: unknown, limit: number): unknown {
  const json = JSON.stringify(value);
  if (json === undefined || encoder.encode(json).byteLength > limit) throw new Error("Invalid data");
  return JSON.parse(json);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export async function handleAssistantEvent(identity: AssistantIdentity, event: AssistantEvent, deps: AssistantDependencies): Promise<AssistantResult> {
  if (!isRecord(identity) || typeof identity.organizationId !== "string" || !idPattern.test(identity.organizationId) ||
      typeof identity.meetingId !== "string" || !idPattern.test(identity.meetingId) ||
      typeof identity.runId !== "string" || !uuidPattern.test(identity.runId) ||
      !Number.isSafeInteger(identity.policyVersion) || identity.policyVersion < 1 ||
      !isRecord(event) || typeof event.id !== "string" || !idPattern.test(event.id) ||
      typeof event.authorId !== "string" || !idPattern.test(event.authorId) ||
      typeof event.text !== "string" || event.text.length > 8000 ||
      !["question", "mention", "message", "speech"].includes(event.kind) || typeof event.fromBot !== "boolean") {
    return { status: "blocked" };
  }
  if (event.fromBot || (event.kind !== "question" && event.kind !== "mention")) return { status: "ignored" };

  const scope = structuredClone(identity);
  const input = structuredClone(event);
  let claimed = false;
  let status: AssistantResult["status"] = "failed";
  try {
    const run = async (): Promise<AssistantResult["status"]> => {
      const policy = await deps.policy.load(structuredClone(scope));
      if (!policy || policy.policyVersion !== scope.policyVersion) return "blocked";
      if (!await deps.policy.isCurrent(structuredClone(scope))) return "blocked";
      if (policy.liveEnabled === false) return "ignored";
      if (policy.liveEnabled !== true || typeof policy.livePrompt !== "string" ||
          (policy.audience !== "private" && policy.audience !== "meeting") ||
          !Array.isArray(policy.workspaceTools) || !Array.isArray(policy.meetingToolNames) ||
          !policy.workspaceTools.every(tool => isRecord(tool) && typeof tool.name === "string" && idPattern.test(tool.name) && (tool.effect === "read" || tool.effect === "write")) ||
          !policy.meetingToolNames.every(name => typeof name === "string" && idPattern.test(name))) return "blocked";
      const allowed = structuredClone(policy.workspaceTools.filter(tool => policy.meetingToolNames.includes(tool.name)));
      const prompt = policy.livePrompt;
      const audience = policy.audience;
      const toolDataAudience = policy.toolDataAudience;
      claimed = await deps.events.claim(structuredClone(scope), input.id);
      if (!claimed) return "ignored";
      if (!await deps.policy.isCurrent(structuredClone(scope))) return "blocked";
      const request: AssistantAnswerRequest = { identity: structuredClone(scope), event: structuredClone(input), prompt, tools: structuredClone(allowed) };
      let answer: unknown = await deps.model.answer(request);
      if (!await deps.policy.isCurrent(structuredClone(scope))) return "blocked";
      if (!isRecord(answer) || typeof answer.text !== "string" || answer.text.length > 8000 ||
          (answer.tools !== undefined && !Array.isArray(answer.tools))) return "blocked";
      const rawCalls = (answer.tools ?? []) as unknown[];
      if (rawCalls.length > 4 || (rawCalls.length > 0 && audience === "meeting" && toolDataAudience !== "meeting")) return "blocked";
      const calls: AssistantToolCall[] = [];
      for (const call of rawCalls) {
        if (!isRecord(call) || typeof call.name !== "string" || !idPattern.test(call.name) || !isRecord(call.arguments) ||
            !allowed.some(tool => tool.name === call.name)) return "blocked";
        try {
          calls.push({ name: call.name, arguments: boundedJson(call.arguments, 8192) as Record<string, unknown> });
        } catch { return "blocked"; }
      }
      for (const call of calls) {
        if (allowed.find(tool => tool.name === call.name)?.effect === "write") {
          const approved = await deps.approvals.isApproved(structuredClone(scope), input.id, structuredClone(call));
          if (!await deps.policy.isCurrent(structuredClone(scope))) return "blocked";
          if (approved !== true) return "blocked";
        }
      }
      if (calls.length) {
        const results: AssistantToolResult[] = [];
        for (const call of calls) {
          if (!await deps.policy.isCurrent(structuredClone(scope))) return "blocked";
          const result = await deps.tools.invoke(structuredClone(scope), structuredClone(call));
          if (!await deps.policy.isCurrent(structuredClone(scope))) return "blocked";
          results.push({ ...structuredClone(call), result: boundedJson(result, 65536) });
        }
        answer = await deps.model.answer({ identity: structuredClone(scope), event: structuredClone(input), prompt, tools: structuredClone(allowed), toolResults: results });
        if (!await deps.policy.isCurrent(structuredClone(scope))) return "blocked";
        if (!isRecord(answer) || typeof answer.text !== "string" || answer.text.length > 8000 ||
            (answer.tools !== undefined && (!Array.isArray(answer.tools) || answer.tools.length > 0))) return "blocked";
      }
      if (!await deps.policy.isCurrent(structuredClone(scope))) return "blocked";
      await deps.chat.reply({ identity: structuredClone(scope), eventId: input.id, authorId: input.authorId, audience, text: answer.text as string });
      return "replied";
    };
    status = await run();
  } catch {
    status = "failed";
  }
  if (claimed) {
    try { await deps.events.complete({ identity: structuredClone(scope), eventId: input.id, status }); }
    catch { status = "failed"; }
  }
  return { status };
}
