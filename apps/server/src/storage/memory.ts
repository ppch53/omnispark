import {
  ObjectTooLargeError,
  PreconditionFailedError,
  type ObjectStore,
} from "./object-store.js";

interface StoredObject {
  bytes: Uint8Array;
  contentType: string;
  etag: string;
  lastModified: number;
}

/** In-memory ObjectStore for tests/dev; URLs are fake https r2.test URLs. */
export class MemoryObjectStore implements ObjectStore {
  private objects = new Map<string, StoredObject>();
  private bucket: string;
  private etagCounter = 0;

  constructor(bucket = "omnispark-vault") {
    this.bucket = bucket;
  }

  /** Test helper simulating a client upload to a presigned staging key. */
  simulateUpload(key: string, bytes: Uint8Array, contentType = "application/octet-stream"): void {
    this.objects.set(key, {
      bytes: new Uint8Array(bytes),
      contentType,
      etag: `mem-etag-${++this.etagCounter}`,
      lastModified: Date.now(),
    });
  }

  hasObject(key: string): boolean {
    return this.objects.has(key);
  }

  objectBytes(key: string): Uint8Array | null {
    const obj = this.objects.get(key);
    return obj ? new Uint8Array(obj.bytes) : null;
  }

  async presignPut(key: string, o: { contentType: string; contentLength: number; expiresInSec: number }) {
    void o;
    return {
      url: `https://r2.test/${this.bucket}/${key}?sig=put`,
      headers: { "Content-Type": o.contentType },
    };
  }

  async presignGet(key: string, o: { expiresInSec: number; responseContentType?: string; responseContentDisposition?: string }) {
    void o;
    return `https://r2.test/${this.bucket}/${key}?sig=get`;
  }

  async getObject(key: string, o: { maxBytes: number; signal?: AbortSignal }) {
    if (o.signal?.aborted) throw new Error("aborted");
    const obj = this.objects.get(key);
    if (!obj) return null;
    if (obj.bytes.length > o.maxBytes) throw new ObjectTooLargeError();
    return { bytes: new Uint8Array(obj.bytes), etag: obj.etag };
  }

  async putObject(key: string, bytes: Uint8Array, o: { contentType: string; contentDisposition?: string; ifNoneMatch?: "*" }) {
    if (o.ifNoneMatch === "*" && this.objects.has(key)) throw new PreconditionFailedError();
    const etag = `mem-etag-${++this.etagCounter}`;
    this.objects.set(key, {
      bytes: new Uint8Array(bytes),
      contentType: o.contentType,
      etag,
      lastModified: Date.now(),
    });
    return { etag };
  }

  async deleteObject(key: string): Promise<void> {
    this.objects.delete(key);
  }

  async listObjects(prefix: string) {
    const out: { key: string; size: number; lastModified: number }[] = [];
    for (const [key, obj] of this.objects) {
      if (key.startsWith(prefix)) {
        out.push({ key, size: obj.bytes.length, lastModified: obj.lastModified });
      }
    }
    return out.sort((a, b) => a.key.localeCompare(b.key));
  }
}
