export interface Statement {
  bind(...values: unknown[]): Statement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  run(): Promise<{ meta: { changes: number } }>;
}
export interface Database {
  prepare(sql: string): Statement;
  batch(statements: Statement[]): Promise<unknown[]>;
}
export interface Bucket {
  get(key: string, options?: { range?: { offset: number; length?: number } | { suffix: number } }): Promise<{
    size: number; body?: ReadableStream<Uint8Array>; range?: { offset: number; length: number };
    arrayBuffer(): Promise<ArrayBuffer>;
  } | null>;
  put?(key: string, body: Uint8Array, options: { httpMetadata: { contentType: string }; onlyIf: { etagDoesNotMatch: string } }): Promise<unknown | null>;
  list?(options: { prefix: string; cursor?: string; limit: number }): Promise<{ objects: Array<{ key: string }>; truncated: boolean; cursor?: string }>;
  delete?(keys: string | string[]): Promise<void>;
}
export interface Env {
  JOBS: Database;
  ARTIFACTS: Bucket;
  APP_ORIGIN: string;
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
  LINEAR_CLIENT_ID: string;
  LINEAR_CLIENT_SECRET: string;
  SLACK_CLIENT_ID?: string;
  SLACK_CLIENT_SECRET?: string;
  TOKEN_ENCRYPTION_KEY: string;
  AI?: { run(model: string, input: Record<string, unknown>): Promise<unknown> };
  ASSETS?: { fetch(request: Request): Promise<Response> };
  CAPTURE_RUNNER?: { fetch(request: Request): Promise<Response> };
  CAPTURE_PIPELINE?: { fetch(request: Request): Promise<Response> };
  SCHEDULER_TOKEN?: string;
  INGEST_SCHEDULER_TOKEN?: string;
}
export class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}
export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new HttpError(400, "Expected a JSON object");
  return value as Record<string, unknown>;
}
export async function boundedJson(response: Response, limit = 1024 * 1024): Promise<unknown> {
  if (!response.body) throw new HttpError(502, "Empty provider response");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const item = await reader.read();
      if (item.done) break;
      size += item.value.byteLength;
      if (size > limit) throw new HttpError(502, "Response exceeds size limit");
      chunks.push(item.value);
    }
  } finally { await reader.cancel(); reader.releaseLock(); }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  try { return JSON.parse(new TextDecoder().decode(bytes)); }
  catch { throw new HttpError(502, "Invalid JSON response"); }
}
export async function requestJson(request: Request, limit = 32 * 1024): Promise<Record<string, unknown>> {
  if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) throw new HttpError(415, "Use application/json");
  try { return object(await boundedJson(new Response(request.body), limit)); }
  catch { throw new HttpError(400, "Invalid or oversized JSON body"); }
}
export function json(value: unknown, status = 200): Response {
  return Response.json(value, { status, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
}
export function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
export function randomToken(): string { return base64url(crypto.getRandomValues(new Uint8Array(32))); }
export async function hash(value: string): Promise<string> {
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))), b => b.toString(16).padStart(2, "0")).join("");
}
export function cookie(request: Request, name: string): string | null {
  return request.headers.get("cookie")?.split(";").map(part => part.trim()).find(part => part.startsWith(`${name}=`))?.slice(name.length + 1) ?? null;
}
export function secureCookie(name: string, value: string, seconds: number): string {
  return `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${seconds}`;
}
export function appOrigin(env: Env): string {
  const url = new URL(env.APP_ORIGIN);
  if (url.protocol !== "https:" || url.origin !== env.APP_ORIGIN) throw new Error("Invalid application origin configuration");
  return url.origin;
}
