import type { PrivateStorage, StoredObject } from "./contracts.ts";

export interface R2ObjectBody {
  size: number;
  httpMetadata?: { contentType?: string };
  arrayBuffer(): Promise<ArrayBuffer>;
}
export interface R2Binding {
  get(key: string): Promise<R2ObjectBody | null>;
  put(key: string, body: Uint8Array, options: { httpMetadata: { contentType: string }; onlyIf: { etagDoesNotMatch: string } }): Promise<unknown | null>;
}
export class R2PrivateStorage implements PrivateStorage {
  private readonly bucket: R2Binding;
  constructor(bucket: R2Binding) { this.bucket = bucket; }
  async get(key: string): Promise<StoredObject | null> {
    const value = await this.bucket.get(key);
    if (!value) return null;
    return { size: value.size, contentType: value.httpMetadata?.contentType ?? "application/octet-stream", arrayBuffer: () => value.arrayBuffer() };
  }
  async put(key: string, object: { body: Uint8Array; contentType: string }): Promise<void> {
    const written = await this.bucket.put(key, object.body, {
      httpMetadata: { contentType: object.contentType }, onlyIf: { etagDoesNotMatch: "*" },
    });
    if (written !== null) return;
    // Canonical artifacts are immutable, including orphans from lost leases.
    const existing = await this.bucket.get(key);
    if (!existing || existing.size !== object.body.byteLength || existing.httpMetadata?.contentType !== object.contentType) throw new Error("Immutable artifact conflict");
    const bytes = new Uint8Array(await existing.arrayBuffer());
    if (bytes.byteLength !== object.body.byteLength || !bytes.every((value, index) => value === object.body[index])) throw new Error("Immutable artifact conflict");
  }
}
