import { boundedJson, HttpError, object } from "./runtime.ts";
export class UnknownExport extends Error {}
export async function createDocument(token: string, title: string): Promise<string> {
  let response: Response;
  try { response = await fetch("https://docs.googleapis.com/v1/documents", { method: "POST", redirect: "manual", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ title: title.slice(0, 255) }), signal: AbortSignal.timeout(20_000) }); }
  catch { throw new UnknownExport("Document creation outcome is unknown"); }
  if (!response.ok) {
    if (response.status >= 500) throw new UnknownExport("Document creation outcome is unknown");
    throw new HttpError(502, "Google Docs rejected document creation");
  }
  try {
    const data = object(await boundedJson(response));
    if (typeof data.documentId !== "string" || !/^[A-Za-z0-9_-]{1,256}$/.test(data.documentId)) throw new Error("Invalid document ID");
    return data.documentId;
  } catch { throw new UnknownExport("Document creation result is unknown"); }
}
export async function insertDocumentNotes(token: string, documentId: string, text: string): Promise<void> {
  try {
    const response = await fetch(`https://docs.googleapis.com/v1/documents/${encodeURIComponent(documentId)}:batchUpdate`, { method: "POST", redirect: "manual", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ requests: [{ insertText: { location: { index: 1 }, text } }] }), signal: AbortSignal.timeout(20_000) });
    if (!response.ok) throw new Error("Document text rejected");
    const data = object(await boundedJson(response));
    if (data.documentId !== documentId || !Array.isArray(data.replies)) throw new Error("Invalid document update response");
  } catch { throw new UnknownExport("Document exists but note insertion needs manual reconciliation"); }
}
export function documentUrl(id: string): string { return `https://docs.google.com/document/d/${id}/edit`; }
