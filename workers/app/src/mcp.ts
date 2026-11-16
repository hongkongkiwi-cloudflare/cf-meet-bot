import { accessToken } from "./auth.ts";
import { boundedJson, HttpError, object } from "./runtime.ts";
import type { Env } from "./runtime.ts";
const ENDPOINT = "https://mcp.linear.app/mcp/readonly";
const PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const READ_TOOLS = new Set(["get_issue", "list_issues", "get_project", "list_projects", "get_team", "list_teams", "get_user", "list_users", "list_comments", "list_issue_statuses", "get_issue_status", "list_issue_labels", "list_cycles", "get_document", "list_documents", "search_documentation"]);
export interface ReadOnlyMcpTool { name: string; description: string; inputSchema: Record<string, unknown> }
export function knownReadOnlyTool(name: string): boolean { return READ_TOOLS.has(name); }
function boundedValue(value: unknown, limit: number): void {
  const json = JSON.stringify(value);
  if (json === undefined || new TextEncoder().encode(json).byteLength > limit) throw new HttpError(502, "MCP data exceeds size limit");
}
export function validateToolArguments(value: unknown, schema: Record<string, unknown>, depth = 0): void {
  if (depth > 12) throw new HttpError(400, "Tool arguments too deep");
  if (Array.isArray(schema.enum) && !schema.enum.some(item => JSON.stringify(item) === JSON.stringify(value))) throw new HttpError(400, "Invalid tool argument");
  if (schema.type === "object") {
    const input = object(value), properties = schema.properties === undefined ? {} : object(schema.properties);
    if (schema.required !== undefined && (!Array.isArray(schema.required) || schema.required.some(key => typeof key !== "string" || !Object.hasOwn(input, key)))) throw new HttpError(400, "Missing tool argument");
    for (const [key, item] of Object.entries(input)) {
      if (!Object.hasOwn(properties, key)) throw new HttpError(400, "Unknown tool argument");
      validateToolArguments(item, object(properties[key]), depth + 1);
    }
  } else if (schema.type === "array") {
    if (!Array.isArray(value) || value.length > 100 || !schema.items) throw new HttpError(400, "Invalid tool array");
    for (const item of value) validateToolArguments(item, object(schema.items), depth + 1);
  } else if (schema.type === "string") {
    if (typeof value !== "string" || value.length > 4000 || /https?:\/\//i.test(value)) throw new HttpError(400, "Invalid tool string");
  } else if (schema.type === "number" || schema.type === "integer") {
    if (typeof value !== "number" || !Number.isFinite(value) || (schema.type === "integer" && !Number.isSafeInteger(value))) throw new HttpError(400, "Invalid tool number");
  } else if (schema.type === "boolean") {
    if (typeof value !== "boolean") throw new HttpError(400, "Invalid tool boolean");
  } else if (schema.type !== "null" || value !== null) throw new HttpError(400, "Unsupported tool argument schema");
  if (Object.keys(schema).some(key => ["$ref", "oneOf", "anyOf", "allOf", "not"].includes(key))) throw new HttpError(400, "Unsupported tool argument schema");
}
async function rpc(token: string, body: unknown, protocol?: string, sessionId?: string): Promise<{ value: Record<string, unknown>; sessionId: string | null }> {
  const response = await fetch(ENDPOINT, { method: "POST", redirect: "manual", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...(protocol ? { "MCP-Protocol-Version": protocol } : {}), ...(sessionId ? { "Mcp-Session-Id": sessionId } : {}) }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new HttpError(502, "Linear MCP connection rejected");
  const contentType = response.headers.get("content-type") ?? "";
  let value: unknown;
  if (contentType.includes("application/json")) value = await boundedJson(response, 256 * 1024);
  else if (contentType.includes("text/event-stream")) {
    if (!response.body) throw new HttpError(502, "Empty MCP stream");
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let text = "";
    let size = 0;
    try {
      while (true) {
        const item = await reader.read();
        if (item.done) break;
        size += item.value.byteLength;
        if (size > 256 * 1024) throw new HttpError(502, "MCP response oversized");
        text += decoder.decode(item.value, { stream: true }).replace(/\r\n/g, "\n");
        let boundary: number;
        while ((boundary = text.indexOf("\n\n")) >= 0) {
          const event = text.slice(0, boundary);
          text = text.slice(boundary + 2);
          const data = event.split("\n").filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
          if (!data) continue;
          const parsed = object(JSON.parse(data));
          if (parsed.id === object(body).id) { value = parsed; break; }
        }
        if (value !== undefined) break;
      }
    } finally { await reader.cancel(); reader.releaseLock(); }
    if (value === undefined) throw new HttpError(502, "MCP response missing matching result");
  } else throw new HttpError(502, "Unsupported MCP response type");
  const result = object(value);
  if (result.jsonrpc !== "2.0" || result.id !== object(body).id || result.error !== undefined || !result.result || typeof result.result !== "object" || Array.isArray(result.result)) throw new HttpError(502, "Invalid MCP RPC result");
  const id = response.headers.get("mcp-session-id");
  if (id && (id.length > 256 || !/^[\x21-\x7e]+$/.test(id))) throw new HttpError(502, "Invalid MCP session");
  return { value: result.result as Record<string, unknown>, sessionId: id };
}
export async function openReadOnlyMcp(env: Env, org: string, connectionVersion: string, current: () => Promise<boolean>): Promise<{ list(): Promise<ReadOnlyMcpTool[]>; call(tool: ReadOnlyMcpTool, args: Record<string, unknown>): Promise<unknown> }> {
  const check = async () => {
    const connection = await env.JOBS.prepare("SELECT version FROM oauth_connections WHERE organization_id = ? AND provider = 'linear' AND mcp_enabled = 1 AND version = ?").bind(org, connectionVersion).first();
    if (!connection || !await current()) throw new HttpError(409, "Assistant authorization changed");
  };
  await check();
  const token = await accessToken(env, org, "linear");
  await check();
  let id = 1;
  const initialized = await rpc(token, { jsonrpc: "2.0", id: id++, method: "initialize", params: { protocolVersion: PROTOCOLS[0], capabilities: {}, clientInfo: { name: "meet-transcription", version: "1.0.0" } } });
  await check();
  const protocol = initialized.value.protocolVersion;
  if (typeof protocol !== "string" || !PROTOCOLS.includes(protocol) || !object(initialized.value.capabilities).tools) throw new HttpError(502, "Unsupported MCP capabilities");
  object(initialized.value.serverInfo);
  const sessionId = initialized.sessionId ?? undefined;
  await check();
  const notification = await fetch(ENDPOINT, { method: "POST", redirect: "manual", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": protocol, ...(sessionId ? { "Mcp-Session-Id": sessionId } : {}) }, body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }), signal: AbortSignal.timeout(15_000) });
  await notification.body?.cancel();
  await check();
  if (notification.status !== 202 && notification.status !== 204) throw new HttpError(502, "MCP initialization was not acknowledged");
  return {
    async list() {
      const tools: ReadOnlyMcpTool[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 5; page++) {
        await check();
        const listed = await rpc(token, { jsonrpc: "2.0", id: id++, method: "tools/list", params: cursor ? { cursor } : {} }, protocol, sessionId);
        await check();
        if (!Array.isArray(listed.value.tools) || listed.value.tools.length > 200) throw new HttpError(502, "Invalid MCP tools list");
        for (const item of listed.value.tools) {
          const entry = object(item);
          if (typeof entry.name !== "string" || !knownReadOnlyTool(entry.name) || !entry.annotations || object(entry.annotations).readOnlyHint !== true) continue;
          const schema = object(entry.inputSchema);
          if (schema.type !== "object" || tools.some(tool => tool.name === entry.name)) throw new HttpError(502, "Invalid MCP tool schema");
          boundedValue(schema, 8192);
          tools.push({ name: entry.name, description: typeof entry.description === "string" ? entry.description.slice(0, 1000) : entry.name, inputSchema: schema });
        }
        boundedValue(tools, 65536);
        if (listed.value.nextCursor === undefined) return tools;
        if (typeof listed.value.nextCursor !== "string" || !listed.value.nextCursor || listed.value.nextCursor.length > 2048 || listed.value.nextCursor === cursor) throw new HttpError(502, "Invalid MCP pagination");
        cursor = listed.value.nextCursor;
      }
      throw new HttpError(502, "MCP tools pagination limit exceeded");
    },
    async call(tool, args) {
      if (!knownReadOnlyTool(tool.name)) throw new HttpError(400, "Tool is not read-only");
      boundedValue(args, 8192);
      validateToolArguments(args, tool.inputSchema);
      await check();
      const result = await rpc(token, { jsonrpc: "2.0", id: id++, method: "tools/call", params: { name: tool.name, arguments: args } }, protocol, sessionId);
      await check();
      boundedValue(result.value, 65536);
      if (result.value.isError === true) throw new HttpError(502, "MCP tool failed");
      return result.value;
    },
  };
}
export async function testMcp(env: Env, org: string): Promise<{ connected: boolean; tools: string[] }> {
  const connection = await env.JOBS.prepare("SELECT mcp_enabled, version FROM oauth_connections WHERE organization_id = ? AND provider = 'linear'").bind(org).first<{ mcp_enabled: number; version: string }>();
  if (!connection?.mcp_enabled) throw new HttpError(409, "Enable the read-only MCP connection in settings first");
  try {
    const token = await accessToken(env, org, "linear");
    const initialized = await rpc(token, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: PROTOCOLS[0], capabilities: {}, clientInfo: { name: "meet-transcription", version: "1.0.0" } } });
    const protocol = initialized.value.protocolVersion;
    if (typeof protocol !== "string" || !PROTOCOLS.includes(protocol)) throw new HttpError(502, "Unsupported MCP protocol version");
    const capabilities = object(initialized.value.capabilities);
    object(initialized.value.serverInfo);
    if (!capabilities.tools || typeof capabilities.tools !== "object") throw new HttpError(502, "MCP server does not advertise tools");
    const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": protocol, ...(initialized.sessionId ? { "Mcp-Session-Id": initialized.sessionId } : {}) };
    const notification = await fetch(ENDPOINT, { method: "POST", redirect: "manual", headers, body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }), signal: AbortSignal.timeout(15_000) });
    if (notification.status !== 202 && notification.status !== 204) throw new HttpError(502, "MCP initialization was not acknowledged");
    await notification.body?.cancel();
    const tools: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 5; page++) {
      const listed = await rpc(token, { jsonrpc: "2.0", id: page + 2, method: "tools/list", params: cursor ? { cursor } : {} }, protocol, initialized.sessionId ?? undefined);
      if (!Array.isArray(listed.value.tools) || listed.value.tools.length > 200) throw new HttpError(502, "Invalid MCP tools list");
      for (const entry of listed.value.tools) {
        const tool = object(entry);
        if (typeof tool.name !== "string" || !/^[A-Za-z0-9_.-]{1,128}$/.test(tool.name)) throw new HttpError(502, "Invalid MCP tool name");
        object(tool.inputSchema);
        tools.push(tool.name);
        if (tools.length > 500) throw new HttpError(502, "MCP tools list oversized");
      }
      if (listed.value.nextCursor === undefined) {
        const updated = await env.JOBS.prepare("UPDATE oauth_connections SET mcp_status = 'connected' WHERE organization_id = ? AND provider = 'linear' AND version = ? AND mcp_enabled = 1")
          .bind(org, connection.version).run();
        if (updated.meta.changes !== 1) throw new HttpError(409, "Linear connection changed during MCP test");
        return { connected: true, tools: [...new Set(tools)] };
      }
      if (typeof listed.value.nextCursor !== "string" || !listed.value.nextCursor || listed.value.nextCursor.length > 2048 || listed.value.nextCursor === cursor) throw new HttpError(502, "Invalid MCP pagination");
      cursor = listed.value.nextCursor;
    }
    throw new HttpError(502, "MCP tools pagination limit exceeded");
  } catch {
    await env.JOBS.prepare("UPDATE oauth_connections SET mcp_status = 'failed' WHERE organization_id = ? AND provider = 'linear' AND version = ? AND mcp_enabled = 1")
      .bind(org, connection.version).run();
    throw new HttpError(502, "Read-only MCP test failed. Reconnect Linear or check provider availability.");
  }
}
