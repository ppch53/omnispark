export interface ObjectStore {
  presignPut(
    key: string,
    o: { contentType: string; contentLength: number; expiresInSec: number },
  ): Promise<{ url: string; headers: Record<string, string> }>;
  presignGet(
    key: string,
    o: { expiresInSec: number; responseContentType?: string; responseContentDisposition?: string },
  ): Promise<string>;
  getObject(key: string, o: { maxBytes: number; signal?: AbortSignal }): Promise<{ bytes: Uint8Array; etag: string | null } | null>;
  putObject(
    key: string,
    bytes: Uint8Array,
    o: { contentType: string; contentDisposition?: string; ifNoneMatch?: "*" },
  ): Promise<{ etag: string | null }>;
  deleteObject(key: string): Promise<void>;
  listObjects(prefix: string): Promise<{ key: string; size: number; lastModified: number }[]>;
}

export class ObjectTooLargeError extends Error {
  constructor() {
    super("object too large");
    this.name = "ObjectTooLargeError";
  }
}

export class PreconditionFailedError extends Error {
  constructor() {
    super("precondition failed");
    this.name = "PreconditionFailedError";
  }
}
