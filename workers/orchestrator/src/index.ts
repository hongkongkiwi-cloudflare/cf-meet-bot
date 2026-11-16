import { DurableObject } from "cloudflare:workers";
import { handleRequest } from "./gateway.ts";
import { captureEnvironment } from "./capture-config.ts";
import { handleScheduledRequest } from "./scheduling.ts";
import { scheduledLifecycle } from "./scheduled-lifecycle.ts";

interface Env {
  CAPTURE_AUTH_TOKEN: string;
  SCHEDULER_TOKEN?: string;
  CAPTURE_MODE?: string;
  DEEPGRAM_API_KEY?: string;
  INGEST_BASE_URL?: string;
  INGEST_ADMIN_TOKEN?: string;
  CAPTURE_CONTAINER: DurableObjectNamespace<CaptureContainer>;
}

export class CaptureContainer extends DurableObject<Env> {
  private ready: Promise<void> | undefined;
  private starting = false;

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("X-Capture-Scheduled") === "1") {
      return scheduledLifecycle(request, this.ctx, this.ctx.container, () => this.forward(request));
    }
    return this.forward(request);
  }

  private async forward(request: Request): Promise<Response> {
    const container = this.ctx.container;
    if (!container) return new Response("Container unavailable", { status: 503 });
    try {
      captureEnvironment(this.env);
    } catch {
      return new Response("Capture configuration missing", { status: 503 });
    }
    // Reset only a settled start: an in-flight start must not be restarted by a concurrent request.
    if (!container.running && !this.starting) this.ready = undefined;
    if (!this.ready) {
      this.starting = true;
      this.ready = this.startContainer(container).finally(() => { this.starting = false; }).catch((error: unknown) => {
        this.ready = undefined;
        throw error;
      });
    }
    try {
      await this.ready;
      await container.setInactivityTimeout(3 * 60 * 60 * 1000);
      if (request.headers.get("X-Capture-Scheduled") === "1") {
        const result = await this.ctx.blockConcurrencyWhile(async () => {
          if (await this.ctx.storage.get("scheduled-cancelled")) return { response: new Response("Scheduled capture was cancelled", { status: 409 }) };
          return { pending: container.getTcpPort(8080).fetch(request) };
        });
        return result.response ?? result.pending!;
      }
      return await container.getTcpPort(8080).fetch(request);
    } catch {
      return new Response("Capture backend unavailable", { status: 502 });
    }
  }

  private async startContainer(container: Container): Promise<void> {
    if (!container.running) {
      container.start({
        image: container.images.base,
        instance: "standard-2",
        enableInternet: true,
        env: captureEnvironment(this.env),
      });
    }
    await container.setInactivityTimeout(3 * 60 * 60 * 1000);
    for (let attempt = 0; attempt < 60; attempt++) {
      try {
        const response = await container.getTcpPort(8080).fetch(
          new Request("http://capture:8080/health", { signal: AbortSignal.timeout(1000) }),
        );
        if (response.ok) return;
      } catch {
        // TCP readiness can lag the running flag during startup.
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new Error("Container readiness timeout");
  }
}

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    if (new URL(request.url).pathname.startsWith("/internal/schedules/")) return handleScheduledRequest(request, env);
    return handleRequest(request, env);
  },
};
