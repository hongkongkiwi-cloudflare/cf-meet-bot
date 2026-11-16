interface LifecycleContext {
  storage: { get<T>(key: string): Promise<T | undefined>; put(key: string, value: unknown): Promise<void> };
  blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T>;
}
interface LifecycleContainer { readonly running: boolean; destroy(): Promise<void> }
export async function scheduledLifecycle(
  request: Request,
  context: LifecycleContext,
  container: LifecycleContainer | undefined,
  forward: () => Promise<Response>,
): Promise<Response> {
  const result = await context.blockConcurrencyWhile(async (): Promise<{ response?: Response; pending?: Promise<Response> }> => {
    const path = new URL(request.url).pathname;
    if (path === "/stop-scheduled") {
      await context.storage.put("scheduled-cancelled", true);
      if (!container) return { response: new Response("Container unavailable", { status: 503 }) };
      // Destroy the per-run container even when native startup never accepted its run identity.
      return { pending: container.destroy().then(() => Response.json({ stopped: true }), () => new Response("Scheduled stop could not be confirmed", { status: 502 })) };
    }
    if (await context.storage.get("scheduled-cancelled")) {
      return { response: path === "/status" ? Response.json({ phase: "unavailable" }) : new Response("Scheduled capture was cancelled", { status: 409 }) };
    }
    const started = await context.storage.get("scheduled-started");
    if (path === "/start-scheduled") {
      if (started) return { response: new Response("Scheduled start already attempted", { status: 409 }) };
      await context.storage.put("scheduled-started", true);
    } else if (!started || !container?.running) {
      return { response: path === "/status" ? Response.json({ phase: "unavailable" }) : new Response("Scheduled capture is not running", { status: 409 }) };
    }
    // forward starts synchronously before its first await; do not hold the DO input gate during readiness.
    return { pending: forward() };
  });
  return result.response ?? result.pending!;
}
