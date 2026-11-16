import { UnknownExport } from "./google-docs.ts";
import { boundedJson, HttpError, object } from "./runtime.ts";
export function validateChannel(channel: unknown): string {
  if (typeof channel !== "string" || !/^[CG][A-Z0-9]{2,63}$/.test(channel)) throw new HttpError(400, "Provide a Slack channel ID beginning with C or G, and invite the bot to that channel");
  return channel;
}
export async function postSlackLink(token: string, channel: string, text: string): Promise<{ id: string; channel: string }> {
  let response: Response;
  try { response = await fetch("https://slack.com/api/chat.postMessage", { method: "POST", redirect: "manual", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ channel, text, unfurl_links: false, unfurl_media: false, parse: "none" }), signal: AbortSignal.timeout(20_000) }); }
  catch { throw new UnknownExport("Slack post outcome is unknown"); }
  if (!response.ok) {
    if (response.status >= 500) throw new UnknownExport("Slack post outcome is unknown");
    throw new HttpError(502, "Slack rejected the message");
  }
  let data: Record<string, unknown>;
  try { data = object(await boundedJson(response)); } catch { throw new UnknownExport("Slack post response is unknown"); }
  if (data.ok === false) {
    if (["internal_error", "fatal_error", "request_timeout", "service_unavailable"].includes(String(data.error))) throw new UnknownExport("Slack post outcome is unknown");
    throw new HttpError(502, "Slack rejected the message. Check channel membership and bot permissions.");
  }
  if (data.ok !== true || data.channel !== channel || typeof data.ts !== "string" || !/^\d+\.\d+$/.test(data.ts)) throw new UnknownExport("Slack message result is unknown");
  return { id: data.ts, channel };
}
