export interface CaptureConfiguration {
  CAPTURE_AUTH_TOKEN?: string;
  CAPTURE_MODE?: string;
  DEEPGRAM_API_KEY?: string;
  INGEST_BASE_URL?: string;
  INGEST_ADMIN_TOKEN?: string;
}

export function captureEnvironment(config: CaptureConfiguration): Record<string, string> {
  const mode = config.CAPTURE_MODE ?? "recording";
  if (mode !== "recording" && mode !== "streaming") throw new Error("Invalid capture mode");
  const token = config.CAPTURE_AUTH_TOKEN;
  if (!token || token.length < 32 || !/^[\x21-\x7e]+$/.test(token)) {
    throw new Error("Invalid capture configuration");
  }
  const env: Record<string, string> = {
    CAPTURE_BIND: "0.0.0.0:8080",
    CAPTURE_MODE: mode,
    CAPTURE_AUTH_TOKEN: token,
  };
  if (mode === "streaming") {
    if (!config.DEEPGRAM_API_KEY) throw new Error("Streaming requires provider configuration");
    env.DEEPGRAM_API_KEY = config.DEEPGRAM_API_KEY;
  }
  if (config.INGEST_BASE_URL !== undefined || config.INGEST_ADMIN_TOKEN !== undefined) {
    if (mode !== "recording" || !config.INGEST_BASE_URL || !config.INGEST_ADMIN_TOKEN) {
      throw new Error("Incomplete ingestion configuration");
    }
    const base = new URL(config.INGEST_BASE_URL);
    if (base.protocol !== "https:" || base.username || base.password || base.search || base.hash || base.pathname !== "/" || base.port) {
      throw new Error("Invalid ingestion origin");
    }
    if (config.INGEST_ADMIN_TOKEN === token || config.INGEST_ADMIN_TOKEN.length < 32 || !/^[\x21-\x7e]+$/.test(config.INGEST_ADMIN_TOKEN)) {
      throw new Error("Invalid ingestion credential");
    }
    env.INGEST_BASE_URL = base.origin;
    env.INGEST_ADMIN_TOKEN = config.INGEST_ADMIN_TOKEN;
  }
  return env;
}
