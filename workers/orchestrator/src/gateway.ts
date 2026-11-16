export interface CaptureEnvironment {
  CAPTURE_AUTH_TOKEN?: string;
  CAPTURE_CONTAINER: {
    getByName(name: string): { fetch(request: Request): Promise<Response> };
  };
}

const routes: Readonly<Record<string, string>> = {
  "/status": "GET",
  "/screenshot": "GET",
  "/start": "POST",
  "/activate": "POST",
  "/stop": "POST",
  "/operator-action": "POST",
};

function reply(status: number, error: string): Response {
  return Response.json({ error }, { status, headers: { "Cache-Control": "no-store" } });
}

async function equalToken(actual: string, expected: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [left, right] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(actual)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ]);
  const a = new Uint8Array(left);
  const b = new Uint8Array(right);
  // Compare fixed-size digests rather than branching on the first mismatched byte.
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a[i] ^ b[i];
  return difference === 0;
}

export async function handleRequest(
  request: Request,
  env: CaptureEnvironment,
): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === "/health") {
    if (request.method !== "GET") return reply(405, "method_not_allowed");
    return Response.json({ status: "ok" }, { headers: { "Cache-Control": "no-store" } });
  }
  if (!env.CAPTURE_AUTH_TOKEN) return reply(503, "configuration_missing");
  if (!await equalToken(request.headers.get("Authorization") ?? "", `Bearer ${env.CAPTURE_AUTH_TOKEN}`)) {
    return reply(401, "unauthorized");
  }
  if (url.search) return reply(400, "queries_not_supported");
  const method = Object.hasOwn(routes, url.pathname) ? routes[url.pathname] : undefined;
  if (!method) return reply(404, "not_found");
  if (request.method !== method) return reply(405, "method_not_allowed");
  try {
    const headers = new Headers({ Authorization: `Bearer ${env.CAPTURE_AUTH_TOKEN}` });
    const contentType = request.headers.get("Content-Type");
    if (contentType) headers.set("Content-Type", contentType);
    let body: Uint8Array | undefined;
    if (request.method === "POST" && request.body) {
      const reader = request.body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      while (true) {
        const result = await reader.read();
        if (result.done) break;
        size += result.value.byteLength;
        if (size > 4096) {
          await reader.cancel();
          return reply(413, "body_too_large");
        }
        chunks.push(result.value);
      }
      body = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        body.set(chunk, offset);
        offset += chunk.byteLength;
      }
    }
    const forwarded = new Request(`http://capture:8080${url.pathname}`, {
      method: request.method,
      headers,
      body: body?.buffer as ArrayBuffer | undefined,
      redirect: "manual",
    });
    const response = await env.CAPTURE_CONTAINER.getByName("feasibility").fetch(forwarded);
    const outward = new Response(response.body, response);
    outward.headers.set("Cache-Control", "no-store");
    outward.headers.set("X-Content-Type-Options", "nosniff");
    return outward;
  } catch {
    return reply(502, "capture_backend_unavailable");
  }
}
